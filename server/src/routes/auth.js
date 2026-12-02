import { Router } from "express";
import bcrypt from "bcryptjs";
import jwt from "jsonwebtoken";
import { User } from "../models/User.js";
import { requireAdmin } from "../middleware/auth.js";
import { toAdminAccount } from "../utils/adminUser.js";
import { ADMIN_SESSION_MS, AUTH_COOKIE, authCookieOptions } from "../utils/authCookie.js";
import { loginRateLimit } from "../middleware/rateLimit.js";

export const authRouter = Router();

authRouter.post("/login", loginRateLimit, async (req, res) => {
  try {
    const email = String(req.body.email || "").toLowerCase().trim();
    const password = String(req.body.password || "");
    const user = await User.findOne({ email });
    if (!user) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const ok = await bcrypt.compare(password, user.passwordHash);
    if (!ok) {
      return res.status(401).json({ message: "Invalid credentials" });
    }

    const token = jwt.sign(
      { sub: user._id.toString(), role: user.role },
      process.env.JWT_SECRET,
      { expiresIn: ADMIN_SESSION_MS / 1000 }
    );

    res.cookie(AUTH_COOKIE, token, authCookieOptions());
    res.json({
      user: toAdminAccount(user),
    });
  } catch (err) {
    console.error(err);
    res.status(500).json({ message: "Login failed" });
  }
});

authRouter.post("/logout", (_req, res) => {
  const { maxAge, ...cookie } = authCookieOptions();
  res.clearCookie(AUTH_COOKIE, cookie);
  res.json({ ok: true });
});

authRouter.get("/me", requireAdmin, (req, res) => {
  res.json({
    user: toAdminAccount(req.user),
  });
});
