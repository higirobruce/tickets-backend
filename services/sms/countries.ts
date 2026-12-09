import { msg } from "../i18n";
import { dialCodeName } from "./dialCodes";

/**
 * What a mobile number looks like in the countries we know better, the part after the country code. The web app
 * has the same table for its forms; this one is what the server trusts. Any other country accepts 6 to 12
 * digits that do not start with 0 (a leading 0 is the way a number is dialled at home, and is not sent abroad).
 */
const COUNTRIES: Record<string, { name: string; mobile: RegExp; hint: string }> = {
  "257": { name: "Burundi", mobile: /^[67]\d{7}$/, hint: msg("8 digits starting with 6 or 7") },
  "250": { name: "Rwanda", mobile: /^7\d{8}$/, hint: msg("9 digits starting with 7") },
};

export const isMobileIn = (code: string, local: string) => (COUNTRIES[code]?.mobile ?? /^[1-9]\d{5,11}$/).test(local);
export const mobileHint = (code: string) => COUNTRIES[code]?.hint ?? msg("6 to 12 digits, not starting with 0");
export const countryName = (code: string) => COUNTRIES[code]?.name ?? dialCodeName(code) ?? `+${code}`;
