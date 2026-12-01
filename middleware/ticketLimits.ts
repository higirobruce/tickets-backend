import { Request, Response } from "express";
import rateLimit from "express-rate-limit";

const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

/** Only wrong codes count: ones that name no ticket, or a ticket the caller may not handle. */
const wrongCodes = (limit: number, keyGenerator?: (req: Request) => string, what = "ticket") =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: false, // the general limit already reports itself in these
    legacyHeaders: false,
    skip: () => isTest,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req: Request, res: Response) => res.statusCode !== 404 && res.statusCode !== 403,
    ...(keyGenerator ? { keyGenerator } : {}),
    message: { errorMessage: `Too many wrong ${what} codes. Try again in a few minutes` },
  });

/** Opening a ticket needs only its code, so each address gets few misses. */
export const publicTicketMisses = wrongCodes(20);

/** Gate scanning is logged in and typed in a hurry: more room, counted for each account. Use after login. */
export const gateTicketMisses = wrongCodes(60, (req) => req.user!._id);

/** Checking a badge online needs only its code, so each address gets few misses. */
export const publicBadgeMisses = wrongCodes(20, undefined, "badge");

/** Gate scanning of staff badges, counted for each account. Use after login. */
export const gateBadgeMisses = wrongCodes(60, (req) => req.user!._id, "badge");
