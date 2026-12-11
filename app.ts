import express, { Express, NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import rateLimit from "express-rate-limit";
import { onlinePayments } from "./services/selling";
import { emailConfigured } from "./services/outbox";
import mongoose from "mongoose";

import usersRoute from "./routes/routeUsers";
import eventsRoute from "./routes/routeEvents";
import paymentsRoute from "./routes/routePayments";
import ticketsRoute from "./routes/routeTickets";
import adminRoute from "./routes/routeAdmin";
import merchantsRoute, { ownRouter as ownSalesRoute } from "./routes/routeMerchants";
import platformUsersRoute from "./routes/routePlatformUsers";
import organiserUsersRoute from "./routes/routeOrganiserUsers";
import uploadsRoute from "./routes/routeUploads";
import badgesRoute from "./routes/routeBadges";
import agentRoute from "./routes/routeAgent";
import smsRoute from "./routes/routeSms";
import { uploadsDir } from "./services/uploads";
import { signupLimits } from "./services/signups";
import { acceptPublicIds, hideIds } from "./services/publicIds";
import { failureText, languageContext, tr } from "./services/i18n";

const app: Express = express();

app.set("trust proxy", 1); // behind nginx; needed for correct client IPs in rate limiting
app.use(helmet());

/** Comma-separated list of allowed browser origins. Unset means any origin (development). */
const allowedOrigins = (process.env.CORS_ORIGIN || "")
  .split(",")
  .map((o) => o.trim())
  .filter(Boolean);
app.use(
  cors({
    origin: allowedOrigins.length ? allowedOrigins : true,
  })
);

app.use(express.json({ limit: "5mb" }));
app.use(express.urlencoded({ extended: true, limit: "5mb" }));
// After the body is read, so the language holds for everything that answers the request.
app.use(languageContext);

// Database ids stay inside: responses carry stand-ins, and requests are translated back.
app.set("json replacer", hideIds);
app.use(acceptPublicIds);

const isTest = process.env.NODE_ENV === "test" || Boolean(process.env.VITEST);
const limiter = (max: number, windowMinutes = 15, exempt?: (req: Request) => boolean) =>
  rateLimit({
    windowMs: windowMinutes * 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    skip: (req) => isTest || Boolean(exempt?.(req)),
    message: () => ({ errorMessage: tr("Too many requests, please try again later") }),
  });

const LOOPBACK = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

/**
 * The web server on this machine reads events to render pages, so all its visitors would share one
 * allowance. Requests through nginx also arrive over loopback, but always carry X-Forwarded-For.
 */
const isLocalEventRead = (req: Request) =>
  req.method === "GET" &&
  /^\/(events|selling)(\/|$)/.test(req.path) &&
  req.headers["x-forwarded-for"] === undefined &&
  LOOPBACK.includes(req.socket.remoteAddress || "");

/**
 * Status checks (about 25 per purchase, from buyers who may share a mobile carrier address) and
 * provider callbacks. Everything else under /payments can prompt a phone or name its owner.
 */
const isPaymentFollowUp = (req: Request) => req.method === "GET" || /\/callback\/?$/i.test(req.path);

app.get("/", (req: Request, res: Response) => {
  res.send("Welcome to Tickets");
});

app.get("/health", (req: Request, res: Response) => {
  const dbUp = mongoose.connection.readyState === 1;
  res.status(dbUp ? 200 : 503).send({ status: dbUp ? "ok" : "degraded", db: dbUp ? "up" : "down" });
});

// Posters are public pictures. Served before the limits, so showing them uses up nobody's allowance,
// and marked so that browsers let the website, on another host name, display them.
app.use(
  "/uploads",
  express.static(uploadsDir(), {
    index: false,
    maxAge: "365d",
    immutable: true, // a new upload always gets a new name
    setHeaders: (res) => res.setHeader("Cross-Origin-Resource-Policy", "cross-origin"),
  })
);

// Credential and payment endpoints get tight limits; everything else a generous one.
// Only the doors that take a password or send a code: managing a team takes many requests.
app.use(["/users/login", "/users/register", "/users/forgot", "/users/reset", "/users/password"], limiter(20));
// Signing up is far rarer than logging in, so it has a much smaller allowance of its own.
app.use("/users/register", ...signupLimits());
// Reversing a payment asks for the password again.
app.use("/agent/payments/:refId/reverse", limiter(20));
// Anyone may sign up as an organiser, so uploading is limited. Only uploads count.
app.use("/uploads", limiter(30, 15, (req) => req.method !== "POST"));
// Lookup names a wallet holder, so it is limited hard against enumeration.
app.use("/payments/lookup", limiter(10, 1));
app.use(
  "/payments",
  limiter(900, 15, (req) => !isPaymentFollowUp(req)),
  limiter(60, 15, isPaymentFollowUp)
);
app.use(
  limiter(
    600,
    15,
    (req) => isLocalEventRead(req) || (req.path.startsWith("/payments/") && isPaymentFollowUp(req)) || req.path.startsWith("/sms/reports/")
  )
);
// One report per SMS, all from the provider's few addresses: after a busy sale there are many at once.
app.use("/sms/reports", limiter(6000));

/** Whether buyers can pay on the website, and whether tickets can be emailed, so that pages say the right thing. */
app.get("/selling", (req: Request, res: Response) => {
  res.send({ online: onlinePayments(), email: emailConfigured() });
});

app.use("/users", usersRoute);
app.use("/events", eventsRoute);
app.use("/payments", paymentsRoute);
app.use("/tickets", ticketsRoute);
// Before the other admin routes: only full admins decide who else works for the platform.
app.use("/admin/platform-users", platformUsersRoute);
app.use("/organiser/users", organiserUsersRoute);
app.use("/organiser", ownSalesRoute);
app.use("/admin", merchantsRoute);
app.use("/admin", adminRoute);
app.use("/agent", agentRoute);
app.use("/sms", smsRoute);
app.use("/badges", badgesRoute);
app.use("/uploads", uploadsRoute);

app.use((req: Request, res: Response) => {
  res.status(404).send({ errorMessage: tr("Not found") });
});

app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  console.error(err);
  if (res.headersSent) return next(err);
  // A request that failed while its body was read never reached the language step above.
  languageContext(req, res, () => res.status(500).send({ errorMessage: failureText(err, undefined, `${err?.message || err}`) }));
});

export default app;
