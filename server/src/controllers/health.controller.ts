import { Request, Response } from "express";

export function getHealth(_req: Request, res: Response): void {
  res.json({
    status: "ok",
    message: "Mero Note API is running",
    timestamp: new Date().toISOString(),
  });
}

export function getKeepalive(req: Request, res: Response): void {
  const startedNs: bigint =
    typeof res.locals.keepaliveStartedNs === "bigint"
      ? res.locals.keepaliveStartedNs
      : process.hrtime.bigint();
  const timestamp = new Date().toISOString();
  res.status(200).json({
    ok: true,
    service: "meronote-api",
    timestamp,
  });
  const durationMs = Number((Number(process.hrtime.bigint() - startedNs) / 1e6).toFixed(2));
  console.log(
    JSON.stringify({
      event: "keepalive",
      timestamp,
      statusCode: 200,
      durationMs,
      method: req.method,
      path: req.originalUrl.split("?")[0],
    })
  );
}
