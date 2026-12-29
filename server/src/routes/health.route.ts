import { Router } from "express";
import { getHealth, getKeepalive } from "../controllers/health.controller";
import { requireCronSecret } from "../middleware/cronSecret.middleware";

const router = Router();

router.get("/health", getHealth);
router.get("/health/keepalive", requireCronSecret, getKeepalive);

export default router;
