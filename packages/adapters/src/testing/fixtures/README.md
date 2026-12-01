Fixtures for the fake app-server. Shapes follow the JSON Schema that `codex app-server generate-json-schema`
(codex-cli 0.166.0) generates. They are hand-written to that schema, not recorded from a live account: M2a makes
no live calls. Email and account id values are dummies; the adapter must ignore them (a test checks this).
