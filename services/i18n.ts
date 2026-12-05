import { AsyncLocalStorage } from "async_hooks";
import type { NextFunction, Request, Response } from "express";
import fr from "./fr";

/**
 * English is the language of the code: a sentence is written in English and looked up for French. The website
 * sends `X-Language` only once a person has chosen a language, so "not chosen" can be told apart from English.
 * Anything missing from the dictionary is shown in English.
 */
export type Language = "en" | "fr";

const store = new AsyncLocalStorage<{ language?: Language }>();

export function chosenLanguage(req: Request): Language | undefined {
  const value = req.headers["x-language"];
  return value === "fr" || value === "en" ? value : undefined;
}

/** Keeps the request's language at hand for everything that runs while answering it. */
export function languageContext(req: Request, _res: Response, next: NextFunction) {
  store.run({ language: chosenLanguage(req) }, next);
}

/** What the person chose, if they did. Used where the phone's country would otherwise decide. */
export const requestLanguage = (): Language | undefined => store.getStore()?.language;

export const currentLanguage = (): Language => requestLanguage() ?? "en";

export const currentLocale = (language: Language = currentLanguage()) => (language === "fr" ? "fr-FR" : "en-GB");

/** Marks a sentence kept in a constant, to be translated where it is used. */
export const msg = <T extends string>(text: T): T => text;

type Values = Record<string, string | number | undefined | null>;

/** The sentence in the request's language, with `{name}` filled in from `values`. */
export function tr(text: string, values: Values = {}, language: Language = currentLanguage()) {
  const line = language === "fr" ? fr[text] ?? text : text;
  return line.replace(/\{(\w+)\}/g, (whole, name) => (name in values ? String(values[name] ?? "") : whole));
}

/** A number as read in the language. French groups with a narrow space that fonts and SMS may lack. */
export const trNumber = (value: number, language: Language = currentLanguage()) =>
  value.toLocaleString(language === "fr" ? "fr-FR" : "en-US").replace(/[\u00a0\u202f]/g, " ");

/**
 * An error nobody wrote a sentence for. English keeps the details; French gets `french`, since the details
 * would be in English. The details are in the server log either way.
 */
export function failureText(err: unknown, french: string = msg("Something went wrong. Try again"), english = `${err}`) {
  if (currentLanguage() === "en") return english;
  console.error(err);
  return tr((err as any)?.name === "ValidationError" ? msg("Some fields are missing or not valid. Check them and try again") : french);
}
