import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { PGlite } from "@electric-sql/pglite";
test("Velona durable budget reservations are bounded and service-role only", async()=>{
  const db = new PGlite();
  try {
    await db.exec("create role anon; create role authenticated; create role service_role bypassrls;");
    const sql=await readFile(new URL("../supabase/migrations/20261231170000_velona_spend_reservations.sql",import.meta.url),"utf8");
    await db.exec(sql); await db.exec(sql);
    const grants=await db.query("select has_function_privilege('authenticated','public.reserve_velona_paise(bigint,bigint)','EXECUTE') as auth, has_function_privilege('anon','public.reserve_velona_paise(bigint,bigint)','EXECUTE') as anon, has_function_privilege('service_role','public.reserve_velona_paise(bigint,bigint)','EXECUTE') as service");
    assert.deepEqual(grants.rows[0],{auth:false,anon:false,service:true});
    await db.exec("set role service_role");
    const reserve=async(p,cap)=>(await db.query("select public.reserve_velona_paise($1::bigint,$2::bigint) as ok",[p,cap])).rows[0].ok;
    assert.equal(await reserve(7,10),true);
    assert.equal(await reserve(4,10),false);
    assert.equal(await reserve(3,10),true);
    assert.equal(await reserve(1,10),false);
    assert.equal(await reserve(-1,10),false);
    await db.exec("reset role");
    const row=await db.query("select reserved_paise::integer as n from public.velona_daily_reservations");
    assert.equal(row.rows[0].n,10);
  } finally { await db.close(); }
});
