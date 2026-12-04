// experimentType of the country-sampling experiment: any participant whose
// country can be inferred, from a Besample `tc` or the CloudFront viewer
// country (IP), in any ISO 3166-1 country. `countrySource` on the row tells
// Besample ('tc') and organic ('geo') participants apart.
export const COUNTRY_SAMPLING = 'country-sampling';

// The same experiment's label before the rename. Existing rows keep it -- it
// is history, and during a rolling deploy the old task keeps writing it
// after the new one is up -- so everything keyed on the experiment type (the
// once-per-session guard, the reservation sweep, completion, the Besample
// session check) must match both.
export const LEGACY_COUNTRY_SAMPLING = 'besample-sampling';

export const COUNTRY_SAMPLING_TYPES = [
  COUNTRY_SAMPLING,
  LEGACY_COUNTRY_SAMPLING,
];

export function isCountrySamplingType(experimentType: unknown): boolean {
  return COUNTRY_SAMPLING_TYPES.includes(experimentType as string);
}
