import mongoose from 'mongoose';
import dotenv from 'dotenv';
import Product from '../models/Product.js';
import Order from '../models/Order.js';
import User from '../models/User.js';

dotenv.config();

const mongoUri = process.env.MONGODB_URI || 'mongodb://localhost:27017/sharabiastore';

// Read-only audit (Phase 0 / 2d of IMPLEMENTATION_PLAN.md).
// Prints aggregate counts only — no customer PII.
const audit = async () => {
  await mongoose.connect(mongoUri);
  console.log('Connected. Running read-only audit...');

  const negativeStock = await Product.find({ stock: { $lt: 0 } }).select('_id stock name').lean();
  console.log(`\nProducts with negative stock: ${negativeStock.length}`);
  negativeStock.forEach((p) => console.log(`  ${p._id} stock=${p.stock} name=${p.name}`));

  const totalProducts = await Product.countDocuments({});
  console.log(`Total products: ${totalProducts}`);

  const ordersByStatus = await Order.aggregate([
    { $group: { _id: '$orderStatus', count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  console.log('\nOrders by orderStatus:');
  ordersByStatus.forEach((r) => console.log(`  ${r._id}: ${r.count}`));

  const ordersByPayment = await Order.aggregate([
    { $group: { _id: '$paymentStatus', count: { $sum: 1 } } },
    { $sort: { _id: 1 } },
  ]);
  console.log('\nOrders by paymentStatus:');
  ordersByPayment.forEach((r) => console.log(`  ${r._id}: ${r.count}`));

  const guestOrders = await Order.countDocuments({ userId: { $exists: false } });
  const nullUserOrders = await Order.countDocuments({ userId: null });
  console.log(`\nGuest orders (no userId field): ${guestOrders}, userId=null: ${nullUserOrders}`);

  const failedOrders = await Order.countDocuments({ orderStatus: 'failed' });
  console.log(`Failed orders (stock was deducted at creation and never restored by current code — verify before Phase 2d repair): ${failedOrders}`);

  const usersByRole = await User.aggregate([
    { $group: { _id: '$role', count: { $sum: 1 } } },
  ]);
  console.log('\nUsers by role:');
  usersByRole.forEach((r) => console.log(`  ${r._id}: ${r.count}`));

  await mongoose.disconnect();
  console.log('\nAudit complete. No data was modified.');
};

audit().catch((err) => {
  console.error('Audit failed:', err.message);
  process.exit(1);
});
