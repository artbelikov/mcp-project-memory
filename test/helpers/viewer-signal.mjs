process.on('message', (message) => {
  if (message === 'SIGINT' || message === 'SIGTERM') {
    process.emit(message, message)
  }
})

if (typeof process.channel?.unref === 'function') {
  process.channel.unref()
}
