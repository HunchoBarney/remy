/**
 * A typed address that can be added without a contact, as strict as the
 * details' participants field: a plain local part, then a domain of
 * letters, digits and hyphens with a 2+ letter TLD
 */
export const EMAIL_PATTERN =
  /^[A-Za-z0-9._%+'-]+@(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z]{2,}$/;
