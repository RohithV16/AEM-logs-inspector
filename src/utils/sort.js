/* One comparator for the string keys the services sort (Sonar S2871).
 *
 * `Object.keys(x).sort()` sorts by UTF-16 code unit. That is what the API has
 * always published, so the comparator keeps exactly that order — a
 * `localeCompare` version would reorder ':' or '-' differently under ICU
 * collation and change every chip list. Providing the comparator explicitly is
 * what the rule asks for; the ordering must not drift with the locale.
 */
const compareStrings = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

module.exports = { compareStrings };
