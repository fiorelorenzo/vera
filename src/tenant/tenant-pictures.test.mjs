// `voices[].pictures`: off unless switched on, refused where no provider can make a picture, and the head is told the routes only then.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import { ANTHROPIC, OPENAI, serviceTenant } from "./tenant-service-models.fixture.mjs";
import { renderEnv } from "../render/render-env.mjs";

const load = (providers, pictures) => {
  const tenant = serviceTenant({ providers, model: `${providers[0].id}/${providers[0].models[0].id}` });
  tenant.voices[0].pictures = pictures;
  return tenant;
};
const routesLine = (tenant) => /^TENANT_PICTURE_ROUTES='(.*)'$/m.exec(renderEnv(tenant))?.[1];

test("pictures are off unless a voice turns them on, and then the head is told no route", () => {
  const tenant = serviceTenant({ providers: [ANTHROPIC, OPENAI], model: "anthropic/claude-sonnet-5" });
  assert.equal(tenant.voices.some((voice) => voice.pictures), false);
  assert.equal(routesLine(tenant), undefined);
});

test("a voice with pictures gives the head the routes, by name of the key and never its value", () => {
  const routes = JSON.parse(routesLine(load([ANTHROPIC, OPENAI], true)));
  assert.deepEqual(routes.map((route) => [route.kind, route.keyEnv]), [["openai", "OPENAI_API_KEY"]]);
});

test("a tenant whose providers make no picture refuses the switch", () => {
  const fixture = parseYaml(readFileSync(new URL("tenant.homebase.fixture.yaml", import.meta.url), "utf8"));
  const voices = fixture.voices.map((voice) => ({ ...voice, model: "anthropic/claude-sonnet-5", pictures: true }));
  assert.throws(() => serviceTenant({ providers: [ANTHROPIC], model: "anthropic/claude-sonnet-5", extra: { voices } }), /no provider of this tenant can make pictures/);
});
