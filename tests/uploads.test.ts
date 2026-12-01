import { describe, it, expect, vi } from "vitest";
import fs from "fs";
import path from "path";
import sharp from "sharp";
import { api, registerAndLogin, registerOrganiser, eventBody } from "./helpers";
import { uploadsDir } from "../services/uploads";
vi.mock("../services/sms", () => ({ default: vi.fn() }));

const picture = (width: number, height: number, background: any = { r: 120, g: 30, b: 160 }, channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background } });

const upload = (token: string | undefined, file?: Buffer, name = "poster.jpg") => {
  const req = api().post("/uploads/posters");
  if (token) req.set("Authorization", `Bearer ${token}`);
  return file ? req.attach("poster", file, name) : req;
};

/** The stored file behind a returned address. */
const stored = (url: string) => path.join(uploadsDir(), "posters", url.split("/").pop()!);
const posters = () => {
  const dir = path.join(uploadsDir(), "posters");
  return fs.existsSync(dir) ? fs.readdirSync(dir).length : 0;
};

describe("poster uploads", () => {
  it("stores a smaller JPEG and answers with its public address", async () => {
    const owner = await registerOrganiser();
    const res = await upload(owner.token, await picture(3000, 1000).png().toBuffer(), "wide.png");
    expect(res.status).toBe(201);
    expect(res.body.url).toMatch(/^http:\/\/api\.test\/uploads\/posters\/[0-9a-f-]{36}\.jpg$/);
    const info = await sharp(stored(res.body.url)).metadata();
    expect([info.format, info.width, info.height]).toEqual(["jpeg", 1600, 533]);
  });

  it("keeps a tall poster tall and never enlarges a small one", async () => {
    const owner = await registerOrganiser();
    const tall = await upload(owner.token, await picture(2000, 4000).jpeg().toBuffer());
    const small = await upload(owner.token, await picture(300, 200).webp().toBuffer(), "small.webp");
    expect(await sharp(stored(tall.body.url)).metadata()).toMatchObject({ width: 1000, height: 2000 });
    expect(await sharp(stored(small.body.url)).metadata()).toMatchObject({ width: 300, height: 200 });
  });

  it("turns a sideways photo upright and drops its hidden data", async () => {
    const owner = await registerOrganiser();
    const photo = await picture(400, 200)
      .withExif({ IFD0: { Copyright: "someone", Software: "camera" } })
      .withMetadata({ orientation: 6 })
      .jpeg()
      .toBuffer();
    expect((await sharp(photo).metadata()).exif).toBeDefined();
    const res = await upload(owner.token, photo);
    const info = await sharp(stored(res.body.url)).metadata();
    expect([info.width, info.height]).toEqual([200, 400]);
    expect(info.exif).toBeUndefined();
    expect(info.orientation).toBeUndefined();
  });

  it("puts white behind transparent areas", async () => {
    const owner = await registerOrganiser();
    const clear = await picture(50, 50, { r: 0, g: 0, b: 0, alpha: 0 }, 4).png().toBuffer();
    const res = await upload(owner.token, clear, "clear.png");
    const pixel = await sharp(stored(res.body.url)).raw().toBuffer();
    expect([...pixel.subarray(0, 3)]).toEqual([255, 255, 255]);
  });

  it("serves the picture so that the website may display and cache it", async () => {
    const owner = await registerOrganiser();
    const { body } = await upload(owner.token, await picture(100, 100).jpeg().toBuffer());
    const res = await api().get(new URL(body.url).pathname);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/jpeg");
    expect(res.headers["cross-origin-resource-policy"]).toBe("cross-origin");
    expect(res.headers["cache-control"]).toContain("immutable");
  });

  it("can be saved on an event", async () => {
    const owner = await registerOrganiser();
    const { body } = await upload(owner.token, await picture(100, 100).jpeg().toBuffer());
    const event = await api().post("/events").set("Authorization", `Bearer ${owner.token}`).send(eventBody({ imageUrl: body.url }));
    expect(event.status).toBe(201);
    expect((await api().get(`/events/${event.body._id}`)).body.imageUrl).toBe(body.url);
  });

  it("lets an admin upload, but not gate staff or a visitor", async () => {
    const admin = await registerAndLogin("admin@example.com");
    const file = await picture(50, 50).jpeg().toBuffer();
    expect((await upload(admin.token, file)).status).toBe(201);

    const owner = await registerOrganiser();
    await api().post("/users/staff").set("Authorization", `Bearer ${owner.token}`)
      .send({ firstName: "Gate", email: "gate-up@example.com", password: "pw-123456" });
    const staff = await api().post("/users/login").send({ username: "gate-up@example.com", password: "pw-123456" });
    const before = posters();
    expect((await upload(staff.body.token, file)).status).toBe(403);
    // Refused before the file is read, so there is nothing to attach.
    expect((await upload(undefined)).status).toBe(401);
    expect(posters()).toBe(before);
  });

  it.each([
    ["text named like a photo", async () => Buffer.from("not a picture"), "photo.jpg"],
    ["an SVG drawing", async () => Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="9" height="9"/>'), "x.svg"],
    ["a GIF", async () => picture(9, 9).gif().toBuffer(), "x.gif"],
  ])("refuses %s", async (_label, file, name) => {
    const owner = await registerOrganiser();
    const before = posters();
    const res = await upload(owner.token, await file(), name);
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toBe("Use a JPG, PNG or WebP picture");
    expect(posters()).toBe(before);
  });

  it("refuses a damaged picture", async () => {
    const owner = await registerOrganiser();
    const whole = await sharp({ create: { width: 600, height: 600, channels: 3, noise: { type: "gaussian", mean: 128, sigma: 40 }, background: "#000" } }).jpeg().toBuffer();
    const res = await upload(owner.token, whole.subarray(0, Math.floor(whole.length / 3)));
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toContain("damaged");
  });

  it("refuses a picture with too many pixels", async () => {
    const owner = await registerOrganiser();
    const res = await upload(owner.token, await picture(8000, 7000).png().toBuffer(), "huge.png");
    expect(res.status).toBe(400);
    expect(res.body.errorMessage).toContain("50 megapixels");
  });

  it("refuses a file over 8 MB", async () => {
    const owner = await registerOrganiser();
    const res = await upload(owner.token, Buffer.alloc(8 * 1024 * 1024 + 1), "big.jpg");
    expect(res.status).toBe(413);
    expect(res.body.errorMessage).toBe("Choose a picture under 8 MB");
  });

  it("asks for a file when none or the wrong field is sent", async () => {
    const owner = await registerOrganiser();
    expect((await upload(owner.token)).status).toBe(400);
    const wrong = await api().post("/uploads/posters").set("Authorization", `Bearer ${owner.token}`)
      .attach("photo", await picture(9, 9).jpeg().toBuffer(), "x.jpg");
    expect(wrong.status).toBe(400);
  });
});
