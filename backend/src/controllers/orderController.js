import { z } from 'zod';
import crypto from 'node:crypto';
import Order from '../models/Order.js';
import Product from '../models/Product.js';
import generateOrderNumber from '../utils/generateOrderNumber.js';

const hashOrderToken = (token) =>
  crypto.createHash('sha256').update(token).digest('hex');

const tokenMatches = (token, storedHash) => {
  if (!token || !storedHash) return false;
  const candidate = Buffer.from(hashOrderToken(token));
  const stored = Buffer.from(storedHash);
  return candidate.length === stored.length && crypto.timingSafeEqual(candidate, stored);
};

// Order Validation Schema
export const orderCreateSchema = z.object({
  customer: z.object({
    name: z.string().trim().min(2, 'Name must be at least 2 characters'),
    email: z.string().trim().email('Invalid email address').optional().or(z.literal('')),
    phone: z.string().trim().min(6, 'Phone must be at least 6 characters'),
    address: z.string().trim().min(5, 'Address must be at least 5 characters')
  }),
  items: z.array(z.object({
    productId: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid product ID format'),
    quantity: z.number().int().min(1, 'Quantity must be at least 1'),
    size: z.string().optional(),
    color: z.string().optional()
  })).min(1, 'Order must contain at least one item'),
  shippingMethod: z.enum(['standard', 'express']).optional().default('standard'),
  utmSource: z.string().optional().default('direct')
});

/**
 * @desc    Create a new order
 * @route   POST /api/orders
 * @access  Public
 */
export const createOrder = async (req, res, next) => {
  try {
    const validatedData = orderCreateSchema.parse(req.body);
    const { customer, items, shippingMethod, utmSource } = validatedData;

    // 2. Fetch each unique product once and calculate totals server-side
    //    (prevent pricing fraud). Quantities are aggregated per product so
    //    duplicate line items reserve stock correctly.
    let subtotal = 0;
    const orderItems = [];
    const productsById = new Map();
    const quantityByProduct = new Map();

    for (const item of items) {
      if (!productsById.has(item.productId)) {
        const product = await Product.findById(item.productId);
        if (!product) {
          res.status(404);
          throw new Error(`Product not found with ID: ${item.productId}`);
        }
        productsById.set(item.productId, product);
        quantityByProduct.set(item.productId, 0);
      }
      quantityByProduct.set(item.productId, quantityByProduct.get(item.productId) + item.quantity);
    }

    for (const item of items) {
      const product = productsById.get(item.productId);
      const itemPrice = product.price;
      subtotal += itemPrice * item.quantity;

      orderItems.push({
        productId: product._id,
        name: product.name,
        price: itemPrice,
        quantity: item.quantity,
        size: item.size || 'One Size',
        color: item.color || product.colors[0] || 'Default',
        image: product.images[0] || 'https://picsum.photos/600/450?random=1'
      });
    }

    // 3. Calculate shipping, tax and total
    const shippingCost = shippingMethod === 'express' ? 10 : 0;
    const taxRate = 0.08; // 8% tax rate
    const tax = Math.round((subtotal * taxRate) * 100) / 100;
    const total = Math.round((subtotal + shippingCost + tax) * 100) / 100;

    // 4. Generate unique order number
    const orderNumber = generateOrderNumber();

    // Per-order access token: plaintext returned once below, hash stored.
    const orderAccessToken = crypto.randomBytes(32).toString('hex');

    // 5. Reserve stock atomically, then save the order as pending_approval.
    //    The conditional $inc can never drive stock negative; if any item
    //    cannot be reserved (or the save fails), already-reserved items are
    //    released (compensating increments) so stock is conserved.
    const reserved = [];
    let savedOrder;
    try {
      for (const [productId, quantity] of quantityByProduct) {
        const updated = await Product.findOneAndUpdate(
          { _id: productId, stock: { $gte: quantity } },
          { $inc: { stock: -quantity } },
          { new: true }
        );
        if (!updated) {
          const current = await Product.findById(productId).select('name stock');
          res.status(409);
          throw new Error(
            `Insufficient stock for product: ${current?.name || productId}. Available: ${current?.stock ?? 0}`
          );
        }
        reserved.push({ productId, quantity });
      }

      const order = new Order({
        orderNumber,
        userId: req.user ? req.user._id : undefined,
        customer,
        items: orderItems,
        shippingMethod,
        shippingCost,
        subtotal,
        tax,
        total,
        paymentStatus: 'pending',
        orderStatus: 'pending_approval',
        utmSource: utmSource || 'direct',
        orderAccessTokenHash: hashOrderToken(orderAccessToken)
      });

      savedOrder = await order.save();
    } catch (reserveErr) {
      for (const { productId, quantity } of reserved) {
        try {
          await Product.findByIdAndUpdate(productId, { $inc: { stock: quantity } });
        } catch (releaseErr) {
          console.error(`Failed to release reserved stock for ${productId}:`, releaseErr.message);
        }
      }
      throw reserveErr;
    }

    const safeOrder = savedOrder.toObject();
    delete safeOrder.orderAccessTokenHash;

    res.status(201).json({
      success: true,
      order: safeOrder,
      // Returned once so the client can fetch this order (guest success page).
      orderAccessToken
    });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Get order details by ID
 * @route   GET /api/orders/:id
 * @access  Owner, admin, or holder of the per-order access token
 *          (X-Order-Token header, returned once at order creation).
 *          Anonymous callers get 404 — order PII is never public.
 */
export const getOrderById = async (req, res, next) => {
  try {
    const order = await Order.findById(req.params.id).select('+orderAccessTokenHash');

    if (!order) {
      res.status(404);
      throw new Error('Order not found');
    }

    const isAdmin = req.user && req.user.role === 'admin';
    const isOwner =
      req.user && order.userId && order.userId.toString() === req.user._id.toString();
    const hasValidToken = tokenMatches(req.get('x-order-token'), order.orderAccessTokenHash);

    if (!isAdmin && !isOwner && !hasValidToken) {
      res.status(404);
      throw new Error('Order not found');
    }

    const safeOrder = order.toObject();
    delete safeOrder.orderAccessTokenHash;

    res.status(200).json({
      success: true,
      order: safeOrder
    });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Get all orders (paginated)
 * @route   GET /api/orders
 * @access  Private (Admin Only)
 */
export const getAllOrders = async (req, res, next) => {
  try {
    const { page = 1, limit = 20 } = req.query;

    const pageNum = Math.max(1, parseInt(page));
    const limitNum = Math.max(1, parseInt(limit));
    const skipNum = (pageNum - 1) * limitNum;

    const totalOrders = await Order.countDocuments({});
    const totalPages = Math.ceil(totalOrders / limitNum);

    const orders = await Order.find({})
      .sort({ createdAt: -1 })
      .skip(skipNum)
      .limit(limitNum);

    res.status(200).json({
      success: true,
      pagination: {
        totalOrders,
        totalPages,
        currentPage: pageNum,
        limit: limitNum
      },
      orders
    });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Update order status
 * @route   PUT /api/orders/:id/status
 * @access  Private (Admin Only)
 */
const ALLOWED_TRANSITIONS = {
  pending_approval: ['processing', 'failed'],
  processing: ['shipped', 'succeeded', 'failed'],
  shipped: ['delivered', 'succeeded'],
  delivered: [],
  succeeded: [],
  failed: []
};

export const updateOrderStatus = async (req, res, next) => {
  try {
    const { orderStatus } = req.body;

    const validStatuses = Object.keys(ALLOWED_TRANSITIONS);
    if (!orderStatus || !validStatuses.includes(orderStatus)) {
      res.status(400);
      throw new Error(`Invalid order status. Must be one of: ${validStatuses.join(', ')}`);
    }

    const order = await Order.findById(req.params.id);

    if (!order) {
      res.status(404);
      throw new Error('Order not found');
    }

    // Idempotent no-op: re-submitting the current status (e.g. admin
    // double-click) succeeds without side-effects such as double restock.
    if (order.orderStatus === orderStatus) {
      return res.status(200).json({
        success: true,
        message: 'Order status unchanged',
        order
      });
    }

    const allowed = ALLOWED_TRANSITIONS[order.orderStatus] || [];
    if (!allowed.includes(orderStatus)) {
      res.status(400);
      throw new Error(`Cannot transition order from '${order.orderStatus}' to '${orderStatus}'`);
    }

    const updates = { orderStatus };
    if (orderStatus === 'succeeded' || orderStatus === 'delivered') {
      updates.paymentStatus = 'paid';
    } else if (orderStatus === 'failed') {
      updates.paymentStatus = 'failed';
    }

    // Conditional on the status we read: only one concurrent transition
    // wins, so side-effects (restock) below fire exactly once.
    const updatedOrder = await Order.findOneAndUpdate(
      { _id: order._id, orderStatus: order.orderStatus },
      updates,
      { new: true }
    );

    if (!updatedOrder) {
      const current = await Order.findById(order._id);
      if (current && current.orderStatus === orderStatus) {
        return res.status(200).json({
          success: true,
          message: 'Order status unchanged',
          order: current
        });
      }
      res.status(409);
      throw new Error('Order status was changed concurrently; please refresh and retry');
    }

    // Release the stock reserved at creation — exactly once, only on the
    // winning transition into 'failed'.
    if (orderStatus === 'failed') {
      for (const item of updatedOrder.items) {
        try {
          await Product.findByIdAndUpdate(item.productId, { $inc: { stock: item.quantity } });
        } catch (restockErr) {
          console.error(`Failed to restock product ${item.productId} for failed order ${updatedOrder.orderNumber}:`, restockErr.message);
        }
      }
    }

    res.status(200).json({
      success: true,
      message: 'Order status updated successfully',
      order: updatedOrder
    });
  } catch (err) {
    next(err);
  }
};

/**
 * @desc    Get logged in user's orders
 * @route   GET /api/orders/my
 * @access  Private
 */
export const getMyOrders = async (req, res, next) => {
  try {
    const orders = await Order.find({ userId: req.user._id }).sort({ createdAt: -1 });

    res.status(200).json({
      success: true,
      orders
    });
  } catch (err) {
    next(err);
  }
};
