// The app needs Node 18+ for Vite 5; the local bridge and embedded MQTT broker
// require Node 20+. Keep the project-wide runtime floor explicit.
const major = Number(process.versions.node.split('.')[0]);
if (major < 20) {
  console.error(
    `\nNode ${process.version} is too old for this project — the local I/O bridge needs Node 20+.\n` +
      `  nvm use            (reads .nvmrc)\n` +
      `  nvm install 20     (if you do not have it yet)\n`,
  );
  process.exit(1);
}
