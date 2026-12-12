import { Router } from "express";
import { giniWriteGateStatus, isLoopbackAddress } from "../utils/giniWriteGateStatus.js";

export const giniWriteGateRouter = Router();

export function sendGiniWriteGateStatus(req, res) {
  if (!isLoopbackAddress(req.socket?.remoteAddress)) {
    res.status(403).json({ message: "Localhost required" });
    return;
  }
  res.json(giniWriteGateStatus());
}

giniWriteGateRouter.get("/platforms/gini/writes-gate", sendGiniWriteGateStatus);
