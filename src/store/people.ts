import type { Person } from "../session/types.js";
import type { Db } from "./db.js";

interface RawPerson {
  profile: string;
  user_id: string;
  name: string;
  role: string;
  updated_by: string | null;
  updated_at: number;
}

function hydrate(r: RawPerson): Person {
  return {
    profile: r.profile,
    userId: r.user_id,
    name: r.name,
    role: r.role,
    updatedBy: r.updated_by,
    updatedAt: Number(r.updated_at),
  };
}

export interface PeopleDao {
  /** One profile's roster, by name. */
  list(profile: string): Promise<readonly Person[]>;
  get(profile: string, userId: string): Promise<Person | undefined>;
  /** Records who someone is, replacing what was said before. */
  set(row: Pick<Person, "profile" | "userId" | "name" | "role" | "updatedBy">, now?: number): Promise<Person>;
  /** Returns false when they were not on the roster. */
  remove(profile: string, userId: string): Promise<boolean>;
  /**
   * Keeps the stored display name current. Leaves the role and its author
   * alone; a no-op for anyone not on the roster.
   */
  rename(profile: string, userId: string, name: string): Promise<void>;
}

export function createPeopleDao(db: Db): PeopleDao {
  const dao: PeopleDao = {
    async list(profile) {
      return (await db.all<RawPerson>("SELECT * FROM people WHERE profile = ? ORDER BY LOWER(name), user_id", [profile])).map(hydrate);
    },
    async get(profile, userId) {
      const r = await db.get<RawPerson>("SELECT * FROM people WHERE profile = ? AND user_id = ?", [profile, userId]);
      return r ? hydrate(r) : undefined;
    },
    async set(row, now = Date.now()) {
      await db.run(
        `INSERT INTO people (profile, user_id, name, role, updated_by, updated_at) VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT (profile, user_id) DO UPDATE SET
           name = excluded.name, role = excluded.role,
           updated_by = excluded.updated_by, updated_at = excluded.updated_at`,
        [row.profile, row.userId, row.name, row.role, row.updatedBy, now],
      );
      return (await dao.get(row.profile, row.userId))!;
    },
    async remove(profile, userId) {
      return (await db.run("DELETE FROM people WHERE profile = ? AND user_id = ?", [profile, userId])) > 0;
    },
    async rename(profile, userId, name) {
      await db.run("UPDATE people SET name = ? WHERE profile = ? AND user_id = ? AND name <> ?", [name, profile, userId, name]);
    },
  };
  return dao;
}
