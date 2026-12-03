import jwt from "jsonwebtoken";
import { User } from "../models/User.js";
import { primaryAdminEmail } from "./adminUser.js";

/**
 * The GINI HTTP fixtures sign in as the configured primary admin.
 * Platform routes still reject every other admin through isPrimaryAdmin.
 */
export async function createGiniPrimaryTestAdmin() {
  const email = primaryAdminEmail();
  const user = await User.create({
    email,
    passwordHash: "hash",
    role: "admin",
    isPrimary: true,
  });
  const token = jwt.sign({ sub: user._id.toString(), role: "admin" }, process.env.JWT_SECRET);
  return { user, token };
}
