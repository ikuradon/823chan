import axios, { type AxiosInstance } from 'axios'

export function createHttpClient(timeoutMilliseconds = 10_000): AxiosInstance {
  return axios.create({
    timeout: timeoutMilliseconds,
  })
}
