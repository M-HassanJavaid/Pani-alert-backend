let offset = 0;

/** Current time for all business rules. Tests can move it; production never does. */
export const now = () => new Date(Date.now() + offset);

/** @param {Date | null} date moves the clock to `date`; null returns to real time */
export function setClock(date) {
  if (process.env.NODE_ENV !== 'test') throw new Error('The clock can only be moved in tests.');
  offset = date ? date.getTime() - Date.now() : 0;
}
