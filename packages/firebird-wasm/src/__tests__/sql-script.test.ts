import { describe, expect, it } from 'vitest';
import { splitStatements } from '../browser/sql-script';

const split = (sql: string) => splitStatements(sql).map((s) => s.sql);

describe('splitStatements', () => {
  it('splits plain statements at ;', () => {
    expect(split('CREATE TABLE a (id INT); INSERT INTO a VALUES (1);')).toEqual([
      'CREATE TABLE a (id INT)',
      'INSERT INTO a VALUES (1)',
    ]);
  });

  it('keeps a procedure body whole without SET TERM', () => {
    const proc = `CREATE PROCEDURE p (n INT) RETURNS (i INT) AS
DECLARE VARIABLE x INT;
BEGIN
  i = 0;
  WHILE (i < n) DO BEGIN
    i = i + 1;
    x = CASE WHEN i > 1 THEN 1 ELSE 0 END;
    SUSPEND;
  END
END`;
    expect(split(proc)).toEqual([proc]);
    expect(split(`${proc};\nSELECT 1 FROM RDB$DATABASE;`)).toEqual([proc, 'SELECT 1 FROM RDB$DATABASE']);
  });

  it('keeps triggers, functions, packages and EXECUTE BLOCK whole', () => {
    const trig = 'CREATE OR ALTER TRIGGER t FOR a BEFORE INSERT AS BEGIN NEW.id = 1; END';
    const fn = 'RECREATE FUNCTION f (x INT) RETURNS INT AS BEGIN RETURN x + 1; END';
    const pkg = 'CREATE PACKAGE k AS BEGIN PROCEDURE a; FUNCTION b RETURNS INT; END';
    const body = 'CREATE PACKAGE BODY k AS BEGIN PROCEDURE a AS BEGIN END FUNCTION b RETURNS INT AS BEGIN RETURN 1; END END';
    const blk = 'EXECUTE BLOCK RETURNS (r INT) AS BEGIN r = 1; SUSPEND; END';
    expect(split([trig, fn, pkg, body, blk].join(';\n') + ';')).toEqual([trig, fn, pkg, body, blk]);
  });

  it('does not end the module at a subroutine', () => {
    const proc = `CREATE PROCEDURE p AS
DECLARE PROCEDURE sub AS
  DECLARE y INT;
BEGIN
  y = 1;
END
DECLARE VARIABLE z INT;
BEGIN
  EXECUTE PROCEDURE sub;
END`;
    expect(split(`${proc}; SELECT 2 FROM RDB$DATABASE`)).toEqual([proc, 'SELECT 2 FROM RDB$DATABASE']);
  });

  it('ends a module without a body at its ;', () => {
    expect(split("CREATE FUNCTION f (x INT) RETURNS INT EXTERNAL NAME 'm!f' ENGINE udr; ALTER TRIGGER t INACTIVE; SELECT 1")).toEqual([
      "CREATE FUNCTION f (x INT) RETURNS INT EXTERNAL NAME 'm!f' ENGINE udr",
      'ALTER TRIGGER t INACTIVE',
      'SELECT 1',
    ]);
  });

  it('ignores keywords in strings, identifiers and comments', () => {
    const proc = `CREATE PROCEDURE p AS BEGIN
  INSERT INTO "END" VALUES ('END; BEGIN'); -- END;
  /* END; */
END`;
    const out = split(`${proc}; SELECT 1`);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatch(/^CREATE PROCEDURE p AS BEGIN\s+INSERT INTO "END" VALUES \('END; BEGIN'\);\s+END$/);
    expect(out[1]).toBe('SELECT 1');
  });

  it('still obeys SET TERM', () => {
    const script = 'SET TERM ^ ;\nCREATE PROCEDURE p AS BEGIN SUSPEND; END^\nSET TERM ; ^\nSELECT 1;';
    expect(split(script)).toEqual(['CREATE PROCEDURE p AS BEGIN SUSPEND; END', 'SELECT 1']);
  });

  it('does not treat a column named like a keyword as a module', () => {
    expect(split('SELECT "begin", 1 AS case_x FROM t; SELECT 2')).toEqual(['SELECT "begin", 1 AS case_x FROM t', 'SELECT 2']);
  });
});
