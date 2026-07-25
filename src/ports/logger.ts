export interface Logger {
  info(message: string, details?: unknown): void
  error(message: string, error?: unknown): void
}

export const consoleLogger: Logger = {
  info(message, details) {
    if (details === undefined) {
      console.log(message)
    } else {
      console.log(message, details)
    }
  },
  error(message, error) {
    if (error === undefined) {
      console.error(message)
    } else {
      console.error(message, error)
    }
  },
}
