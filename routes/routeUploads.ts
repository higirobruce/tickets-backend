import { Router } from "express";
import multer from "multer";
import { allowOwn, ensureUserAuthorized } from "../middleware/auth";
import { MAX_POSTER_BYTES, PosterError, savePoster } from "../services/uploads";
import { tr } from "../services/i18n";

let router = Router();

/** One file, held in memory: only the processed copy is ever written to disk. */
const receive = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_POSTER_BYTES, files: 1, fields: 0 },
}).single("poster");

/** Takes an event poster and answers with the address to save on the event. */
router.post("/posters", ensureUserAuthorized, allowOwn(["events.manage"], "organiser"), (req, res) => {
  receive(req, res, async (err: unknown) => {
    if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
      return res.status(413).send({ errorMessage: tr("Choose a picture under 8 MB") });
    }
    if (err || !req.file) {
      return res.status(400).send({ errorMessage: tr("Choose one picture to upload") });
    }
    try {
      res.status(201).send({ url: await savePoster(req.file.buffer) });
    } catch (error) {
      if (error instanceof PosterError) return res.status(400).send({ errorMessage: tr(error.message) });
      console.error("Poster upload failed:", error);
      res.status(500).send({ errorMessage: tr("The picture could not be saved. Try again") });
    }
  });
});

export default router;
