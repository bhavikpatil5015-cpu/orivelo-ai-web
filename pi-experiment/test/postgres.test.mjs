import { PGlite } from "@electric-sql/pglite";
import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

// Synthetic schema only: proof of a transactional operation receipt pattern,
// NOT a production Supabase migration. No server-side test execution is claimed.
test("Postgres receipt atomicity, revision fencing, tenant scope and client evidence denial",{timeout:60000},async()=>{
 const db=new PGlite();
 const t=performance.now();
 try {
 await db.exec(`
 CREATE ROLE fixture_client;
 CREATE ROLE fixture_service;
 CREATE TABLE files(uid text, project text, path text, content text NOT NULL, revision int NOT NULL, PRIMARY KEY(uid,project,path));
 CREATE TABLE receipts(uid text, project text, run text, operation text, path text NOT NULL, expected int NOT NULL, desired text NOT NULL, revision int NOT NULL, PRIMARY KEY(uid,project,run,operation));
 CREATE TABLE browser_reports(uid text, project text, result jsonb);
 CREATE TABLE trusted_execution(uid text, project text, run text, snapshot text, result jsonb);
 REVOKE ALL ON files,receipts,browser_reports,trusted_execution FROM PUBLIC,fixture_client;
 GRANT INSERT ON browser_reports TO fixture_client;
 GRANT SELECT,INSERT,UPDATE ON files,receipts TO fixture_service;
 GRANT SELECT ON trusted_execution TO fixture_service;
 INSERT INTO files VALUES ('a','one','math.js','a-b',1),('b','two','math.js','a-b',1);
 CREATE FUNCTION fixture_mutate(u text,p text,r text,o text,f text,expected_revision int,desired_content text)
 RETURNS int LANGUAGE plpgsql SECURITY INVOKER SET search_path=public,pg_temp AS $$
 DECLARE old files%ROWTYPE; receipt receipts%ROWTYPE; next_revision int;
 BEGIN
   SELECT * INTO old FROM files WHERE uid=u AND project=p AND path=f FOR UPDATE;
   IF NOT FOUND THEN RAISE EXCEPTION 'not owned'; END IF;
   SELECT * INTO receipt FROM receipts WHERE uid=u AND project=p AND run=r AND operation=o;
   IF FOUND THEN
      IF receipt.path<>f OR receipt.expected<>expected_revision OR receipt.desired<>desired_content THEN RAISE EXCEPTION 'operation identity conflict'; END IF;
      RETURN receipt.revision;
   END IF;
   IF old.revision<>expected_revision THEN RAISE EXCEPTION 'revision conflict'; END IF;
   next_revision:=old.revision+(CASE WHEN old.content=desired_content THEN 0 ELSE 1 END);
   UPDATE files SET content=desired_content,revision=next_revision WHERE uid=u AND project=p AND path=f;
   INSERT INTO receipts VALUES(u,p,r,o,f,expected_revision,desired_content,next_revision);
   RETURN next_revision;
 END $$;
 REVOKE ALL ON FUNCTION fixture_mutate(text,text,text,text,text,int,text) FROM PUBLIC,fixture_client;
 GRANT EXECUTE ON FUNCTION fixture_mutate(text,text,text,text,text,int,text) TO fixture_service;
 `);
 const apply=async (...params)=>(await db.query("select fixture_mutate($1,$2,$3,$4,$5,$6,$7) AS rev",params)).rows[0].rev;
 await db.exec("SET ROLE fixture_service");
 const args=["a","one","run-1","op-1","math.js",1,"a+b"];
 assert.equal(await apply(...args),2);
 assert.equal(await apply(...args),2);
 await assert.rejects(apply(...args.slice(0,-1),"a*b"),/operation identity conflict/);
 await assert.rejects(apply("a","two","run-1","op-2","math.js",1,"a+b"),/not owned/);
 await assert.rejects(apply("a","one","run-1","op-2","math.js",1,"a*c"),/revision conflict/);
 assert.equal(await apply("a","one","run-1","op-3","math.js",2,"a+b"),2);
 await db.exec("RESET ROLE");
 const state=(await db.query("SELECT uid,revision,content FROM files ORDER BY uid")).rows;
 assert.deepEqual(state,[{uid:"a",revision:2,content:"a+b"},{uid:"b",revision:1,content:"a-b"}]);
 await db.exec("SET ROLE fixture_client");
 await db.query("INSERT INTO browser_reports VALUES ($1,$2,$3)",["a","one",{ok:true,compilerExecuted:true,source:"server"}]);
 await assert.rejects(db.exec("INSERT INTO trusted_execution VALUES ('a','one','run-1','fake','{}')"),/permission denied/);
 await assert.rejects(db.exec("INSERT INTO receipts VALUES ('a','one','forged','op','math.js',1,'a+b',2)"),/permission denied/);
 await assert.rejects(db.exec("SELECT fixture_mutate('a','one','run-1','op-5','math.js',2,'a*b')"),/permission denied/);
 await db.exec("RESET ROLE");
 assert.equal((await db.query("SELECT count(*)::int AS n FROM trusted_execution")).rows[0].n,0);
 console.log("POSTGRES_FIXTURE_MS",Math.round(performance.now()-t));
 }finally{await db.close();}
});
