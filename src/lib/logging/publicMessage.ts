/**
 * The message of an error this app threw on purpose for the user to read (a
 * plain `Error`, such as "Invoice not found"), or the fallback for anything
 * else. Subclasses and errors carrying a code or cause come from the runtime,
 * the database or the network, and their messages can hold queries and hosts:
 * a failed query's text contains column names such as "balance", so matching
 * on words alone lets it through
 *
 * `CrossBookReferenceError` is matched by name, so this stays free of the
 * database module that defines it
 */
const publicMessage = (err: unknown, fallback: string): string => {
  if (!(err instanceof Error)) return fallback;
  if (err.name === "CrossBookReferenceError") return err.message;
  if (Object.getPrototypeOf(err) !== Error.prototype) return fallback;
  if ("code" in err || "cause" in err) return fallback;

  return err.message || fallback;
};

export default publicMessage;
