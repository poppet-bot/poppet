import { describe, expect, test } from "bun:test";

import { mentionedSkills, skillMentionAt } from "#src/skills/skill-mentions";

describe("mentionedSkills", () => {
  test.each([
    ["Run $deploy on staging", ["deploy"]],
    ["$deploy", ["deploy"]],
    ["Please use $weekly-review.", ["weekly-review"]],
    ['Try ($deploy), "$audit_2"!', ["deploy", "audit_2"]],
    ["First $deploy\nthen $deploy and $audit", ["deploy", "audit"]],
    ["Run `echo $HOME` first", []],
    ["```sh\nexport PATH=$HOME/bin\necho $deploy\n```\nthen $audit", ["audit"]],
    ["```sh\necho $deploy", []],
    ["Use ${deploy} or \\$deploy", []],
    ["cd $HOME/src && FOO=$deploy make", []],
    ["$deploy=1 $deploy.sh $deploy:/bin", []],
    ["It costs $5.00, or US$5", []],
    ["a$deploy $ deploy $", []],
  ])("when the message is %j, names %j", (text, names) => {
    expect(mentionedSkills(text)).toEqual(names);
  });
});

describe("skillMentionAt", () => {
  test.each([
    ["Use ($re|v), please", "rev"],
    ["📝\nTry $|", ""],
    ["Say `$de|p`", undefined],
    ["Type `echo $de|", undefined],
    ["```sh\necho $de|p", undefined],
    ["cost US$5|", undefined],
    [String.raw`echo \$HO|ME`, undefined],
    ["open $de|p/file", undefined],
    ["set $de|p=1", undefined],
    ["run $de|p.sh", undefined],
  ])("when editing %j, offers completion for %j", (marked, name) => {
    const cursor = marked.indexOf("|");
    const text = marked.replace("|", "");
    const target = skillMentionAt(text, cursor);
    expect(target && text.slice(target.start + 1, target.end)).toBe(name);
  });
});
