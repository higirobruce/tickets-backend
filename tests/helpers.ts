import request from "supertest";
import app from "../app";
import { eventModel } from "../models/events";
import { userModel } from "../models/users";
import { merchantModel, pointOfSaleModel } from "../models/merchants";
import { databaseId } from "../services/publicIds";

export const api = () => request(app);

/** The database id behind what the API sent, for reading or writing the database directly. */
export const dbId = (value: any) => databaseId(value) ?? value;

/** A whole response body with its database ids restored. */
export const fromApi = (body: any): any => JSON.parse(JSON.stringify(body), (_field, value) => (typeof value === "string" ? dbId(value) : value));

export async function registerAndLogin(
  email = "gate@example.com",
  password = "pw-123456"
) {
  await api().post("/users").send({
    firstName: "Gate",
    lastName: "Staff",
    email,
    password,
    phoneNumber: { countryCode: "250", phone: "788000000" },
  });
  const res = await api().post("/users/login").send({ username: email, password });
  return { token: res.body.token as string, user: res.body.user };
}

export async function seedEvent(overrides: any = {}) {
  return eventModel.create({
    imageUrl: "https://images.unsplash.com/x",
    title: "Kigali Jazz Junction",
    date: new Date("2030-01-01T18:00:00Z"),
    artist: "Someone",
    location: "Kigali",
    packages: [
      { title: "Regular", price: 5000, currency: "RWF" },
      { title: "VIP", price: 20000, currency: "RWF" },
    ],
    ...overrides,
  });
}

/** Brings every event to an hour from now, so that the gate is open for it. */
export async function openGates() {
  await eventModel.updateMany({}, { $set: { date: new Date(Date.now() + 60 * 60 * 1000) }, $unset: { endDate: 1 } });
}

/** Signs an organiser up, activates them as an admin would, and logs them in. */
export async function registerOrganiser(email = "owner@example.com", organisation = "Kigali Live") {
  const signup = await api().post("/users/register").send({
    firstName: "Olive",
    lastName: "Owner",
    email,
    password: "pw-123456",
    organisation,
    phoneNumber: { countryCode: "250", phone: "788111222" },
  });
  if (signup.status !== 201) return { status: signup.status, token: undefined as any, user: undefined as any, body: signup.body };
  await userModel.updateOne({ email: email.toLowerCase() }, { $set: { status: "active" } });
  const res = await api().post("/users/login").send({ username: email, password: "pw-123456" });
  return { status: signup.status, token: res.body.token as string, user: res.body.user, body: res.body };
}

export const eventBody = (overrides: any = {}) => ({
  imageUrl: "https://images.unsplash.com/photo-1",
  title: "Iwacu Muzika Festival",
  date: "2030-12-05T16:00:00.000Z",
  artist: "Various",
  location: "Kigali Arena",
  packages: [
    { title: "Regular", price: 5000, currency: "RWF" },
    { title: "VIP", price: 20000, currency: "RWF" },
  ],
  ...overrides,
});

/**
 * A merchant and a point of sale, made once per test: buyers can then pay to a merchant code, and an agent
 * can be created with `{ role: "agent", ...desk }`.
 */
export async function seedDesk(code = "778899") {
  const merchant: any = (await merchantModel.findOne({ code })) ?? (await merchantModel.create({ code, name: `Merchant ${code}` }));
  const place: any = (await pointOfSaleModel.findOne()) ?? (await pointOfSaleModel.create({ name: "Zanzi Bar", address: "Bujumbura, Avenue 18" }));
  return { pointOfSale: String(place._id), merchants: [String(merchant._id)], phoneNumber: { countryCode: "257", phone: "79000100" } };
}
