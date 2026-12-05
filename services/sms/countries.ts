import { msg } from "../i18n";

/**
 * What a mobile number looks like in each country we can text, the part after the country code. The web app has the
 * same table for its forms; this one is what the server trusts. A country with an SMS route but no entry here
 * accepts any 6 to 12 digits.
 */
const COUNTRIES: Record<string, { name: string; mobile: RegExp; hint: string }> = {
  "257": { name: "Burundi", mobile: /^[67]\d{7}$/, hint: msg("8 digits starting with 6 or 7") },
  "250": { name: "Rwanda", mobile: /^7\d{8}$/, hint: msg("9 digits starting with 7") },
};

export const isMobileIn = (code: string, local: string) => (COUNTRIES[code]?.mobile ?? /^\d{6,12}$/).test(local);
export const mobileHint = (code: string) => COUNTRIES[code]?.hint ?? msg("6 to 12 digits");
export const countryName = (code: string) => COUNTRIES[code]?.name ?? `+${code}`;
