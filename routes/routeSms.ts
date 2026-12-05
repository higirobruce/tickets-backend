import { Router } from "express";
import { applyReport, rightToken } from "../services/smsReports";
import { tr } from "../services/i18n";

const router = Router();

/**
 * Africa's Talking, Pindo, SMS.to and SMSGate post here what became of each SMS. The address they are given ends with
 * SMS_REPORT_TOKEN; anything else is told there is nothing here.
 */
router.post("/reports/:token", async (req, res, next) => {
  try {
    if (!rightToken(String(req.params.token))) return res.status(404).send({ errorMessage: tr("Not found") });
    if (!(await applyReport(req.body))) return res.status(400).send({ errorMessage: tr("Not a delivery report") });
    res.send({ ok: true });
  } catch (err) {
    next(err);
  }
});

export default router;
