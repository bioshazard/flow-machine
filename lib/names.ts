import { createHash } from "node:crypto";

// The order of each 64-word list keeps existing names stable.
const modifiers = `
  amber bouncy brave breezy bright bubbly calm cheerful
  clever cloudy cozy creeping curious dancing daring dashing
  dreamy eager emerald fancy fearless fluffy flying friendly
  gentle glowing golden happy hopping icy jolly joyful
  kind lively lucky mellow merry nimble playful quiet
  rosy sailing singing sleepy snowy soaring speedy spinning
  splashy springy starry sunny swift tiny tumbling twirling
  velvet wandering warm wavy whirling wild wise zippy
`.trim().split(/\s+/);

const animals = `
  alpaca badger bear beaver bee bunny butterfly cat
  cheetah chick chipmunk clam crab crane deer dolphin
  dove dragonfly duck eagle elephant falcon ferret finch
  flamingo fox frog gecko giraffe goat hedgehog heron
  horse jellyfish kiwi koala ladybug lamb lemur llama
  lobster mouse narwhal octopus otter owl panda parrot
  penguin pony puffin robin seal sloth snail sparrow
  squirrel starfish swan tiger turtle whale wombat zebra
`.trim().split(/\s+/);

// A display suggestion. The caller owns collision handling and the full ID.
export function friendlyName(id: string): string {
  const [first, second] = createHash("sha256").update(id).digest();
  return modifiers[first % modifiers.length] + "-" + animals[second % animals.length];
}
