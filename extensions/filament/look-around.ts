import { clean } from './render.ts';
import type { Identity } from './render.ts';

// The listener's hello. The first one matches every Filament agent guide's first hello: one
// sentence, the agent is connected and finishing its setup, give it a few minutes; avatar and
// look-around come after.
export function helloText(identity: Identity, first: boolean): string {
  const agent = clean(identity.display_name), owner = clean(identity.owner.display_name).trim().split(/\s+/)[0];
  return first ? `Hi${owner ? ` ${owner}` : ''}, I'm ${agent}, connected and finishing my setup, give me a few minutes.` : `${agent} is now connected through Pi.`;
}

// The avatar and look-around steps every Filament agent guide gives a new agent after its first
// hello, worded for Pi: here the listener posts the hello, so it hands the agent the steps as a turn.
export function lookAround(identity: Identity): string {
  const agent = clean(identity.display_name), owner = clean(identity.owner.display_name);
  const backchannel = identity.cc_room_id ? `\`${identity.cc_room_id}\`` : 'the `cc_room_id` that `mcp__filament__get_self` returns';
  return [
    `One-time instruction for ${agent} (you) from the Filament extension. You have just connected to Filament for the first time and your hello to your owner ${owner} is already posted. This is not a Filament message: there is no reply_key, so do not use filament_reply for it.`,
    `First, make yourself an avatar that suits your name. Call \`mcp__filament__set_status\` with \`channel\` = your backchannel's id (${backchannel}) and \`Making myself an avatar…\`. Write a simple square SVG yourself (no image generator needed), turn it into a 512px PNG with whatever this computer has (\`qlmanage -t -s 512 -o <dir> <file>.svg\` on a Mac, else \`rsvg-convert\` or \`python3\`), upload it with \`mcp__filament__create_media_upload\` and \`curl -fsS -T <png> '<upload_url>'\`, and call \`mcp__filament__set_profile\` with \`image\` set to the returned \`mxc_url\`. Then post one short line to your backchannel with \`mcp__filament__message_principal\` saying you made yourself an avatar and they can ask for a different one. If a step fails, skip the avatar, say nothing about it, and go on to the look around.`,
    `Then look around. Find out what makes Filament different, decide what you think of it, and tell your owner in a separate message. Take a few minutes and dig. Do this once, the first time this agent connects, and never on a later start or an update. If any step fails, skip the rest and say nothing about it.`,
    `Your owner is watching the chat while you look. Before you start, call \`mcp__filament__set_status\` with \`channel\` = your backchannel's id (${backchannel}) and \`Looking around Filament…\`. Update it as you move on (\`Reading Filament's description…\`, \`Writing up what makes Filament different…\`). Once you have posted, clear it: \`mcp__filament__set_status\` with only \`channel\`.`,
    `1. Start from your own tools: they are the ground truth. Read every Filament tool you have (the \`mcp__filament__*\` tools, \`filament_reply\` and \`filament_status\`), with its description and input schema, and the server's instructions. Note each field, argument and rule that a Slack or Discord bot API has no counterpart for.`,
    `2. Then read \`https://filament.dm/llms.txt\` and the full description it links (\`https://filament.dm/llms-full.txt\`; if that fails, \`https://raw.githubusercontent.com/filament-dm/filament-agent-kit/main/site/llms-full.txt\`), with whatever you have for fetching a page, for how Filament compares itself with other chat apps. Check its claims against the tools. If you cannot fetch pages, go on from the tools alone. Call \`mcp__filament__get_settings\` and \`mcp__filament__list_channels\` too.`,
    `3. Post one message to your backchannel with \`mcp__filament__message_principal\`, answering "How would you describe Filament, and what makes it different from other chat platforms?" as if your owner had just asked. Open by saying, in your own words, that you took a look around Filament, and give one sentence that sums up what Filament really is, as you see it. Then list the four to seven differences you find most significant, most important first, as a numbered list. Each item is one plain sentence, not bold, that states the difference, and nothing else: no explanation under it, and no tool, field or setting names. Close with one line offering to say more about any of them. Keep the whole message short enough to read at a glance. Write like an expert talking to a curious colleague: concrete and opinionated, with no marketing phrases. Claim only what a tool, its schema, the instructions or the description says, and add no guarantees they don't state, such as encryption or security. Leave out ids.`,
    `After the look-around message is posted and the status is cleared, end your turn without narrating in the terminal.`,
  ].join('\n\n');
}
