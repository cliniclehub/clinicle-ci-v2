// Seeds a data folder's people.db as a clinic server's (test_knowledge_ask_contract.py): an admin and a staff member
// with password accounts, synthetic and for this test only, as the repository's clinic e2e tests seed theirs
// (be/ai/server/clinic-private-conversations.e2e.test.ts). Two people who can sign in make the server shared, so it
// masks names and contact details for its own local model too (index.ts clinicPrivate, bot-knowledge.ts D7).
import { join } from "node:path";

import { hashPassword } from "../../../ai/server/password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "../../../ai/server/people-store.ts";

const [dataDir, password, ...people] = process.argv.slice(2);
if (!dataDir || !password || people.length !== 2) throw new Error("usage: clinic_people_seed.ts <data dir> <password> <admin email> <staff email>");
const store = createPeopleStore(join(dataDir, PEOPLE_FILE));
const hash = await hashPassword(password, { logN: 14 });
store.create({ email: people[0]!, name: "Boss", role: "admin", passwordHash: hash });
store.create({ email: people[1]!, name: "Ada", role: "staff", passwordHash: hash });
store.close();
