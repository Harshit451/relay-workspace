export async function initializeStartup({ User }) {
  // Only presence is transient. Workspace grants and conversation visibility require explicit actions.
  await User.updateMany({ presence: 'online' }, { $set: { presence: 'offline', lastSeenAt: new Date() } });
}
