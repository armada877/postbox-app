import { startPostbox } from "./server.ts";
import { parseTarget } from "./listen.ts";

function required(name: string) {
  const value = process.env[name];
  if (!value) {
    console.error(`missing ${name}`);
    process.exit(1);
  }
  return value;
}

const devNoAuth = process.env.POSTBOX_DEV_NO_AUTH === "1";

const app = startPostbox({
  devNoAuth,
  journalPath: required("POSTBOX_JOURNAL"),
  assistant: parseTarget(required("POSTBOX_ASSISTANT")),
  allowedLogin: devNoAuth ? "" : required("POSTBOX_LOGIN"),
  origin: devNoAuth ? "http://localhost" : required("POSTBOX_ORIGIN"),
  enrollFile: required("POSTBOX_ENROLL_FILE"),
  ownAddresses: devNoAuth ? [] : required("POSTBOX_OWN_ADDRS").split(",").map((address) => address.trim()),
  page: parseTarget(required("POSTBOX_PAGE")),
  journalApi: parseTarget(required("POSTBOX_JOURNAL_API")),
});

function stop() {
  app.close();
  setTimeout(() => process.exit(0), 1000).unref();
}

process.once("SIGTERM", stop);
process.once("SIGINT", stop);
console.log(devNoAuth ? "postbox started WITHOUT login and passkey checks" : "postbox started");
