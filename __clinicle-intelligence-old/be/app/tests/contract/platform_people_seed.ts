// A clinic server's people.db for test_platform_read_contract.py: an owner, an admin, a staff member and Clinicle
// support, each with the password the test passes. Synthetic accounts in a throwaway data folder.
// Usage: node platform_people_seed.ts <dataDir> <password>
import { join } from "node:path";

import { hashPassword } from "../../../ai/server/password-hash.ts";
import { createPeopleStore, PEOPLE_FILE } from "../../../ai/server/people-store.ts";

const [dataDir, password] = process.argv.slice(2);
if (!dataDir || !password) throw new Error("usage: platform_people_seed.ts <dataDir> <password>");
const people = createPeopleStore(join(dataDir, PEOPLE_FILE));
const passwordHash = await hashPassword(password, { logN: 14 });
for (const [email, role] of [["owner@clinic.example", "owner"], ["admin@clinic.example", "admin"], ["staff@clinic.example", "staff"], ["support@clinicle.example", "platform"]] as const) {
  people.create({ email, role, passwordHash });
}
people.close();
