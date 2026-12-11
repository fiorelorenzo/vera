/**
 * TENANT-ONLY (LOR-708). Never goes upstream: see docs/fork.md.
 *
 * Personal skills: with the tenant layer active (`TENANT_ACCESS` set) a skill of the head's own skills feature (the database ones, written
 * with the `skills.create` capability) is resolved and readable by its AUTHOR alone. LibreChat's ACL lets a skill be shared with a
 * person or a group or made public; this is the head's rule on top: the ACL says who MAY be given a skill, and a personal skill is
 * never given to anyone else. Every place that turns "the skills the ACL gives this person" into "the skills they resolve" (the list,
 * the skill tool and `read_file` by name, an agent's allowlist, the pages of `/api/skills` and `/api/agents/skills`) goes through
 * `ownSkillIds` or `ownsPersonalSkill`. With `TENANT_ACCESS` unset the head is plain upstream and nothing here narrows.
 */
const mongoose = require('mongoose');
const { markPersonalSkillIds, getDeploymentSkillRegistry } = require('@librechat/api');
const { tenantActive } = require('~/server/services/tenantAccess');
const library = require('~/server/services/Skills/library');

/**
 * The ids in `ids` that are `user`'s own database skills. A skill another person shared with them, or made
 * public, is not theirs to resolve; with the tenant layer inactive `ids` are returned as they are. The author is read from the skill document,
 * never from the request.
 * @param {Array<import('mongoose').Types.ObjectId | string>} ids ACL-accessible skill ids
 * @param {{ _id?: unknown, id?: string } | null | undefined} user the verified session's user
 */
async function ownSkillIds(ids, user) {
  if (!tenantActive()) {
    return ids;
  }
  const author = user?._id ?? user?.id;
  const Skill = mongoose.models.Skill;
  if (ids.length === 0 || !author || !Skill) {
    return [];
  }
  // LOR-920: once the person's database skills are copied into their library, the library is where they are read (the
  // registry carries it); the database ones are not read any more. Until then they are, exactly as before.
  if (await library.copyComplete(user)) {
    return [];
  }
  const own = await Skill.find({ _id: { $in: ids }, author })
    .select('_id')
    .lean();
  return own.map((doc) => doc._id);
}

/**
 * `ids` as the signed-in person's own skills, marked so a voice's allowlist does not keep them out (`markPersonalSkillIds`): for
 * the lists of skills a person may EDIT.
 */
async function withOwnSkillIds(ids = [], user) {
  const own = await ownSkillIds(ids, user);
  return tenantActive() ? markPersonalSkillIds([...own], own) : own;
}

/**
 * LOR-727: the product's and the team's skills load before a person's own, so a personal skill under one of their names would
 * sit next to it and be read as either. A name a deployment skill has is refused at write, with the wording the team's own
 * skills use. The owner's learned skills count only where the owner's directory is resolved for everyone (tenant layer inactive).
 * @param {unknown} name
 */
function deploymentNameTaken(name) {
  if (typeof name !== 'string' || name === '') {
    return false;
  }
  const includeOwnerOnly = !tenantActive();
  return getDeploymentSkillRegistry()
    .list()
    .some(
      (skill) =>
        // A person's library skill is theirs alone (LOR-920): another person's name is not taken by it, and not told.
        skill.name === name &&
        skill.sourceMetadata.person === undefined &&
        (includeOwnerOnly || skill.sourceMetadata.ownerOnly !== true),
    );
}

function nameRefusal(name) {
  const error = new Error('Skill validation failed');
  error.code = 'SKILL_VALIDATION_FAILED';
  error.issues = [
    {
      field: 'name',
      code: 'NAME_TAKEN',
      message: `"${name}" is the name of a built-in or team skill. Choose a different name: those load first, so yours would never be read.`,
    },
  ];
  return error;
}

/** `createSkill` that refuses a name a built-in or team skill has (LOR-727). */
const refuseDeploymentName = (createSkill) => (data) => {
  if (deploymentNameTaken(data?.name)) {
    return Promise.reject(nameRefusal(data.name));
  }
  return createSkill(data);
};

/** `updateSkill` that refuses renaming a skill to a name a built-in or team skill has (LOR-727). */
const refuseDeploymentRename = (updateSkill) => (args) => {
  if (deploymentNameTaken(args?.update?.name)) {
    return Promise.reject(nameRefusal(args.update.name));
  }
  return updateSkill(args);
};

module.exports = {
  nameRefusal,
  ownSkillIds,
  withOwnSkillIds,
  deploymentNameTaken,
  refuseDeploymentName,
  refuseDeploymentRename,
};
