import { Router } from "express";
import { giniSkuCreateWriteGateStatus } from "../utils/giniSkuCreateGates.js";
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

function diagnosticRequestAllowed(req) {
  const headers = req.headers || {};
  return isLoopbackAddress(req.socket?.remoteAddress) && localDiagnosticHost(headers) && !hasForwardedHeader(headers);
}

function refuseRemoteDiagnostic(res) {
  res.status(403).json({ message: "Localhost required" });
}

export function sendGiniWriteGateStatus(req, res) {
  if (!diagnosticRequestAllowed(req)) {
    refuseRemoteDiagnostic(res);
    return;
  }
  res.json(giniWriteGateStatus());
}

export function sendGiniSkuCreateWriteGateStatus(req, res) {
  if (!diagnosticRequestAllowed(req)) {
    refuseRemoteDiagnostic(res);
    return;
  }
  res.json(giniSkuCreateWriteGateStatus());
}

giniWriteGateRouter.get("/platforms/gini/writes-gate", sendGiniWriteGateStatus);
giniWriteGateRouter.get("/platforms/gini/sku-create/writes-gate", sendGiniSkuCreateWriteGateStatus);
