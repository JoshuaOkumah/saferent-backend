// A lease's rent due dates, as the agreement states them:
//  - Monthly: on rentDueDay, from the first such day on or after the start;
//  - Biannually: the start date, then every six months;
//  - Annually: the start date and each anniversary;
// all within the term. Dates are calendar days in UTC ("YYYY-MM-DD").

const DAY_MS = 24 * 60 * 60 * 1000;

const utcDay = (date) => new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));

/** Same day `months` later, clamped to the month's last day. */
const addMonthsUtc = (date, months) => {
  const y = date.getUTCFullYear();
  const m = date.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(date.getUTCDate(), last)));
};

const periodKey = (date) => utcDay(date).toISOString().slice(0, 10);

/** "2027-01-01" → Date at UTC midnight, or null if it isn't a real date. */
const parsePeriod = (value) => {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isNaN(date.getTime()) || periodKey(date) !== value ? null : date;
};

const rentDueDates = (lease) => {
  const start = utcDay(new Date(lease.startDate));
  const end = utcDay(new Date(lease.endDate));
  const dates = [];
  if (lease.paymentFrequency === "Monthly") {
    const day = lease.rentDueDay || 1;
    let first = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), day));
    if (first < start) first = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, day));
    for (let i = 0; ; i++) {
      const d = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + i, day));
      if (d > end) break;
      dates.push(d);
    }
  } else {
    const step = lease.paymentFrequency === "Biannually" ? 6 : 12;
    for (let i = 0; ; i++) {
      const d = addMonthsUtc(start, i * step);
      if (d > end) break;
      dates.push(d);
    }
  }
  return dates;
};

/** Is `period` (a Date) one of the lease's due dates? */
const isDueDate = (lease, period) => rentDueDates(lease).some((d) => d.getTime() === period.getTime());

module.exports = { rentDueDates, isDueDate, parsePeriod, periodKey, utcDay, DAY_MS };
