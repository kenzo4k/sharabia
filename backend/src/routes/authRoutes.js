import express from 'express';
import rateLimit from 'express-rate-limit';
import { login, register, updateProfile, getMe } from '../controllers/authController.js';
import { protect } from '../middleware/auth.js';

const router = express.Router();

// Stricter brute-force limit for credential endpoints (the global API
// limiter in server.js is much more generous for normal browsing).
const authLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  message: {
    success: false,
    message: 'Too many authentication attempts. Please try again after 15 minutes.'
  },
  standardHeaders: true,
  legacyHeaders: false
});

router.post('/login', authLimiter, login);
router.post('/register', authLimiter, register);
router.put('/profile', protect, updateProfile);
router.get('/me', protect, getMe);

export default router;
