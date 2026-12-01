import { eventModel } from "../models/events";
import { isObjectId } from "../services/slugs";


export async function getAllEvents() {
  try {
    let events = await eventModel.find({});
    return events;
  } catch (err) {
    throw Error(`${err}`);
  }
}

/** An event by the slug in its web address, or by database id (older links, and the app's own calls). */
export async function findEvent(key: string) {
  try {
    return await (isObjectId(key) ? eventModel.findById(key) : eventModel.findOne({ slug: key.toLowerCase() }));
  } catch (err) {
    throw Error(`${err}`);
  }
}

export async function createEvent(eventDoc: any) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await new eventModel(eventDoc).save();
    } catch (err: any) {
      // Two events with the same title saved at the same moment: take the next free slug.
      if (err?.code === 11000 && err?.keyPattern?.slug && attempt < 5) continue;
      throw Error(`${err}`);
    }
  }
}
