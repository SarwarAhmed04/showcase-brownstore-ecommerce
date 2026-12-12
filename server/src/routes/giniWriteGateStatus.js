import { Router } from "express";
import { giniWriteGateStatus, isLoopbackAddress } from "../utils/giniWriteGateStatus.js";

const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "127.0.0.1:5000", "localhost:5000"]);
const FORWARDED_HEADERS = new Set(["x-forwarded-for", "x-real-ip", "forwarded"]);

export const giniWriteGateRouter = Router();

function localDiagnosticHost(headers) {
  const host = headers?.host;
  if (typeof host !== "string") return false;
  return LOCAL_HOSTS.has(host.trim().toLowerCase());
}

function hasForwardedHeader(headers) {
  if (!headers) return false;
  return Object.keys(headers).some((name) => FORWARDED_HEADERS.has(String(name).toLowerCase()));
}

export function sendGiniWriteGateStatus(req, res) {
  const headers = req.headers || {};
  if (!isLoopbackAddress(req.socket?.remoteAddress) || !localDiagnosticHost(headers) || hasForwardedHeader(headers)) {
    res.status(403).json({ message: "Localhost required" });
    return;
  }
  res.json(giniWriteGateStatus());
}

giniWriteGateRouter.get("/platforms/gini/writes-gate", sendGiniWriteGateStatus);
