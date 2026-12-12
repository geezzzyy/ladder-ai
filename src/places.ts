/**
 * Where people are, and the money that follows from it.
 *
 * Two currencies are charged: naira in Nigeria and US dollars everywhere
 * else, because those are what one Nigerian business can take through
 * Paystack. Everyone still sees prices in their own currency, worked out
 * from the dollar price at the day's rate and marked as approximate.
 */

export type Charged = "NGN" | "USD";

/**
 * How finely each charged currency is counted. A task on a cheap model costs
 * a fraction of a cent, so dollars are kept in hundredths of a cent; kobo are
 * already small enough. Balances are whole numbers of these units.
 */
export const UNITS_PER_MAJOR: Record<Charged, number> = { NGN: 100, USD: 10_000 };
/** Units in the smallest amount a payment can be made in (a kobo, a cent). */
export const UNITS_PER_PAYABLE: Record<Charged, number> = { NGN: 1, USD: 100 };

/** [country code, name, the currency its people think in]. The largest countries of each region; anyone else chooses "Somewhere else". */
const LIST: [string, string, string][] = [
  ["NG", "Nigeria", "NGN"], ["GH", "Ghana", "GHS"], ["KE", "Kenya", "KES"], ["ZA", "South Africa", "ZAR"], ["EG", "Egypt", "EGP"], ["ET", "Ethiopia", "ETB"],
  ["TZ", "Tanzania", "TZS"], ["UG", "Uganda", "UGX"], ["RW", "Rwanda", "RWF"], ["ZM", "Zambia", "ZMW"], ["CM", "Cameroon", "XAF"], ["CI", "Côte d'Ivoire", "XOF"],
  ["SN", "Senegal", "XOF"], ["MA", "Morocco", "MAD"], ["DZ", "Algeria", "DZD"], ["CD", "DR Congo", "CDF"], ["AO", "Angola", "AOA"], ["ZW", "Zimbabwe", "USD"],
  ["IN", "India", "INR"], ["PK", "Pakistan", "PKR"], ["BD", "Bangladesh", "BDT"], ["ID", "Indonesia", "IDR"], ["PH", "Philippines", "PHP"], ["VN", "Vietnam", "VND"],
  ["TH", "Thailand", "THB"], ["MY", "Malaysia", "MYR"], ["LK", "Sri Lanka", "LKR"], ["NP", "Nepal", "NPR"], ["TR", "Türkiye", "TRY"], ["SA", "Saudi Arabia", "SAR"],
  ["AE", "United Arab Emirates", "AED"], ["JP", "Japan", "JPY"], ["KR", "South Korea", "KRW"], ["CN", "China", "CNY"],
  ["BR", "Brazil", "BRL"], ["MX", "Mexico", "MXN"], ["AR", "Argentina", "ARS"], ["CO", "Colombia", "COP"], ["PE", "Peru", "PEN"], ["CL", "Chile", "CLP"],
  ["EC", "Ecuador", "USD"], ["BO", "Bolivia", "BOB"], ["VE", "Venezuela", "USD"], ["GT", "Guatemala", "GTQ"], ["DO", "Dominican Republic", "DOP"],
  ["GB", "United Kingdom", "GBP"], ["IE", "Ireland", "EUR"], ["FR", "France", "EUR"], ["DE", "Germany", "EUR"], ["ES", "Spain", "EUR"], ["IT", "Italy", "EUR"],
  ["PT", "Portugal", "EUR"], ["NL", "Netherlands", "EUR"], ["BE", "Belgium", "EUR"], ["PL", "Poland", "PLN"], ["RO", "Romania", "RON"], ["UA", "Ukraine", "UAH"],
  ["US", "United States", "USD"], ["CA", "Canada", "CAD"], ["AU", "Australia", "AUD"],
  ["ZZ", "Somewhere else", "USD"],
];

/**
 * The countries Paystack is used for unless the operator says otherwise: Africa, which is what it is built for.
 * People anywhere else pay through the second rail, when there is one.
 */
export const AFRICA: readonly string[] = ["NG", "GH", "KE", "ZA", "EG", "ET", "TZ", "UG", "RW", "ZM", "CM", "CI", "SN", "MA", "DZ", "CD", "AO", "ZW"];

export interface Place { code: string; name: string; currency: string }
export const PLACES: Place[] = LIST.map(([code, name, currency]) => ({ code, name, currency }));
const BY_CODE = new Map(PLACES.map((p) => [p.code, p]));

export const placeOf = (code: unknown): Place | undefined => (typeof code === "string" ? BY_CODE.get(code.toUpperCase()) : undefined);
/** What someone there is charged in. */
export const chargedIn = (place: Place): Charged => (place.code === "NG" ? "NGN" : "USD");
