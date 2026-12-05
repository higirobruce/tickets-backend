import { Request, Response } from "express";
import rateLimit from "express-rate-limit";
import { msg, tr } from "../services/i18n";

const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);

const refused = (res: Response) => res.statusCode === 404 || res.statusCode === 403;

/** Only wrong codes count: ones that name no ticket, or a ticket the caller may not handle. */
const TICKET_CODES = msg("Too many wrong ticket codes. Try again in a few minutes");
const BADGE_CODES = msg("Too many wrong badge codes. Try again in a few minutes");

const wrongCodes = (limit: number, keyGenerator?: (req: Request) => string, message: string = TICKET_CODES, wrong = refused) =>
  rateLimit({
    windowMs: 15 * 60 * 1000,
    limit,
    standardHeaders: false, // the general limit already reports itself in these
    legacyHeaders: false,
    skip: () => isTest,
    skipSuccessfulRequests: true,
    requestWasSuccessful: (_req: Request, res: Response) => !wrong(res),
    ...(keyGenerator ? { keyGenerator } : {}),
    message: () => ({ errorMessage: tr(message) }),
  });

/** Opening a ticket needs only its code, so each address gets few misses. */
export const publicTicketMisses = wrongCodes(20);

/** The "check a ticket" box on an event page answers "invalid" with a 200, so the route marks its misses. */
export const publicCheckMisses = wrongCodes(20, undefined, TICKET_CODES, (res) => Boolean(res.locals.miss));

/** Gate scanning is logged in and typed in a hurry: more room, counted for each account. Use after login. */
export const gateTicketMisses = wrongCodes(60, (req) => req.user!._id);

/** Checking a badge online needs only its code, so each address gets few misses. */
export const publicBadgeMisses = wrongCodes(20, undefined, BADGE_CODES);

/** Gate scanning of staff badges, counted for each account. Use after login. */
export const gateBadgeMisses = wrongCodes(60, (req) => req.user!._id, BADGE_CODES);
