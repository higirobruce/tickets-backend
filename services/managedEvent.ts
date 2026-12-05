import { Request, Response } from "express";
import { findEvent } from "../controllers/controllerEvents";
import { canManageEvent } from "./access";
import { tr } from "./i18n";
import type { Right } from "./rights";

/**
 * Loads the event in :id and answers 404/403 itself when the caller may not manage it. `right` is what a
 * platform user needs for what is being done.
 */
export async function loadManagedEvent(req: Request, res: Response, right: Right) {
  const event = await findEvent(String(req.params.id));
  if (!event) {
    res.status(404).send({ errorMessage: tr("Event not found") });
    return null;
  }
  if (!canManageEvent(req.user!, event, right)) {
    res.status(403).send({ errorMessage: tr("You do not manage this event") });
    return null;
  }
  return event;
}
