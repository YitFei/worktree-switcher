// {db.dotnet}: the .NET Key=Value connection string of a database (Npgsql, SqlClient, MySqlConnector).
import assert from "node:assert/strict";
import { test } from "node:test";
import { dotnetConnString, parseConnString } from "../src/db/conn-string.js";

const base = { host: "localhost", port: 5432, database: "app_feat", user: "wts_app", password: "pw" };

test("dotnet: the key names of each type's .NET provider", () => {
  assert.equal(dotnetConnString("postgres", base), "Host=localhost;Port=5432;Database=app_feat;Username=wts_app;Password=pw");
  assert.equal(dotnetConnString("mssql", { ...base, port: 1433 }), "Server=localhost,1433;Database=app_feat;User Id=wts_app;Password=pw");
  assert.equal(dotnetConnString("mysql", { ...base, port: 3306 }), "Server=localhost;Port=3306;Database=app_feat;Uid=wts_app;Pwd=pw");
});

test("dotnet: no password in the admin string means no Password key", () => {
  assert.equal(dotnetConnString("postgres", { ...base, password: undefined }), "Host=localhost;Port=5432;Database=app_feat;Username=wts_app");
});

test("dotnet: a password with special characters stays one value and reads back unchanged", () => {
  for (const password of ["a;b", 'q"uote', "it's", "x=y", " lead and trail ", `m;"'=\ix`, "p@ss/w:rd?#%", "100%"]) {
    for (const type of ["postgres", "mssql", "mysql"] as const) {
      const text = dotnetConnString(type, { ...base, password });
      const parsed = parseConnString(type, text);
      assert.ok(parsed, `${type} ${JSON.stringify(password)} did not parse`);
      assert.equal(parsed.password, password);
      assert.equal(parsed.user, "wts_app");
      assert.equal(parsed.database, "app_feat");
      assert.equal(parsed.host, "localhost");
    }
  }
  // Quoting rule of .NET connection strings: a value with ; is wrapped in " and a " is doubled.
  assert.equal(dotnetConnString("postgres", { ...base, password: 'a;"b' }), 'Host=localhost;Port=5432;Database=app_feat;Username=wts_app;Password="a;""b"');
});
