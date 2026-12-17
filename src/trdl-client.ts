import NodeVault = require("node-vault")
import os = require("os")
import axios from "axios"

// node-vault builds its axios instance from axios.defaults when the client is created. Following a redirect would
// resend the AppRole secret_id and X-Vault-Token to whatever address the Location header names.
axios.defaults.maxRedirects = 0

const requestTimeoutMs = 60000
const pollIntervalMs = 200
const pollRetryIntervalMs = 5000
const taskRetryIntervalMs = 60000

type TaskLogger = (taskID: string, msg: string) => void

export interface TrdlClientOptions {
    vaultAddr: string
    vaultToken?: string
    vaultApproleAuth?: VaultApproleAuth
    retry: boolean
    maxDelay: number
}

export interface VaultApproleAuth {
    roleID: string
    secretID: string
}

class NonRetryableError extends Error {}

class TaskFinishedError extends Error {}

export class TrdlClient {
    private vaultToken?: string
    private vaultApproleAuth?: VaultApproleAuth
    private vaultClient: NodeVault.client
    private retry: boolean
    private maxDelay: number

    constructor(opts: TrdlClientOptions) {
        this.vaultToken = opts.vaultToken
        this.vaultApproleAuth = opts.vaultApproleAuth
        this.retry = opts.retry
        this.maxDelay = opts.maxDelay

        if (this.vaultToken != null && this.vaultApproleAuth != null) {
            throw new Error(`unable to use vaultToken and vaultApproleAuth at the same time`)
        }

        this.vaultClient = NodeVault({
            endpoint: opts.vaultAddr,
            token: opts.vaultToken,
            requestOptions: { timeout: requestTimeoutMs },
        })
    }

    private async prepareVaultRequestOptions(opts?: NodeVault.Option): Promise<NodeVault.Option | undefined> {
        if (this.vaultApproleAuth == null) {
            return opts
        }

        var resp = await this.vaultClient.write(`auth/approle/login`, { role_id: this.vaultApproleAuth.roleID, secret_id: this.vaultApproleAuth.secretID })

        opts ||= {}
        opts.headers ||= {}
        opts.headers["X-Vault-Token"] = resp.auth.client_token

        return opts
    }

    async release(projectName: string, gitTag: string, taskLogger: TaskLogger): Promise<void> {
        await this.runTask(projectName, `${projectName}/release`, { git_tag: gitTag }, taskLogger)
    }

    async publish(projectName: string, taskLogger: TaskLogger): Promise<void> {
        await this.runTask(projectName, `${projectName}/publish`, {}, taskLogger)
    }

    private async runTask(projectName: string, path: string, data: any, taskLogger: TaskLogger): Promise<void> {
        const deadline = Date.now() + this.maxDelay * 1000

        while (true) {
            try {
                const taskID = await this.createTask(path, data, deadline)
                await this.watchTask(projectName, taskID, taskLogger, deadline)
                return
            } catch (e) {
                if (e instanceof NonRetryableError) {
                    throw e
                }
                console.error(`[ERROR] ${e}`)
            }

            if (!this.retry) {
                throw new Error(`${path} operation failed and retry is disabled`)
            }

            if (Date.now() + taskRetryIntervalMs >= deadline) {
                throw new Error(`${path} operation exceeded maximum retry duration of ${this.maxDelay} seconds`)
            }

            console.log(`[INFO] Retrying ${path} in 1 minute...`)
            await this.delay(taskRetryIntervalMs)
        }
    }

    private async createTask(path: string, data: any, deadline: number): Promise<string> {
        while (true) {
            const requestOptions = await this.prepareVaultRequestOptions()

            try {
                const resp = await this.vaultClient.write(path, data, requestOptions)
                return resp.data.task_uuid
            } catch (e) {
                if (requestMayHaveReachedServer(e)) {
                    throw new NonRetryableError(`${path} request may have reached Vault without a usable response (${e}): the task may have been created, check the task list in Vault before running the operation again`)
                }

                if (e.message == "busy") {
                    if (Date.now() >= deadline) {
                        throw new NonRetryableError(`${path} operation exceeded maximum retry duration of ${this.maxDelay} seconds: server is busy`)
                    }

                    console.log(`Will retry request at ${path} after 5sec: server is busy at the moment`)
                    await this.delay(5000)
                    continue
                }

                throw e
            }
        }
    }

    private async watchTask(projectName: string, taskID: string, taskLogger: TaskLogger, deadline: number): Promise<void> {
        taskLogger(taskID, `Started release task ${taskID}`)

        var cursor = 0

        while (true) {
            try {
                const task = (await this.vaultClient.read(`${projectName}/task/${taskID}`, await this.prepareVaultRequestOptions())).data

                // The plugin answers the log request of a queued task with an error. The log of a finished task is
                // printed on a best-effort basis: its status is already known.
                if (task.status != "QUEUED") {
                    try {
                        cursor = await this.printTaskLog(projectName, taskID, cursor, taskLogger)
                    } catch (e) {
                        if (!["SUCCEEDED", "FAILED", "CANCELED"].includes(task.status)) {
                            throw e
                        }
                        console.error(`[ERROR] Reading the log of trdl task ${taskID}, which has finished as ${task.status}: ${e}`)
                    }
                }

                switch (task.status) {
                    case "SUCCEEDED":
                        return
                    case "FAILED":
                        throw new TaskFinishedError(`trdl task ${taskID} has failed: ${task.reason}`)
                    case "CANCELED":
                        // The plugin cancels the tasks it finds unfinished after a restart; a task canceled through the
                        // API ends as FAILED. With retry enabled, both are started again.
                        throw new TaskFinishedError(`trdl task ${taskID} has been canceled: ${task.reason}`)
                }
            } catch (e) {
                if (e instanceof TaskFinishedError) {
                    throw e
                }
                if (!this.retry || Date.now() >= deadline) {
                    const reason = this.retry ? `maxDelay of ${this.maxDelay} seconds ran out` : "retry is disabled"
                    throw new NonRetryableError(`stopped watching trdl task ${taskID} because ${reason} (${e}): the task may still be running, check it in Vault before running the operation again`)
                }

                console.error(`[ERROR] Watching task ${taskID}: ${e}. Will retry in 5sec`)
                await this.delay(pollRetryIntervalMs)
                continue
            }

            await this.delay(pollIntervalMs)
        }
    }

    private async printTaskLog(projectName: string, taskID: string, cursor: number, taskLogger: TaskLogger): Promise<number> {
        // node-vault no longer forwards the request-style qs option, so the query goes into the path.
        var resp = await this.vaultClient.read(`${projectName}/task/${taskID}/log?limit=1000000000&offset=${cursor}`, await this.prepareVaultRequestOptions())

        if (resp.data.result.length == 0) {
            return cursor
        }

        // TODO: Server should give line-by-line logs output, instead of byte-based. Log lines are never written partially as arbitrary bytes-stream.
        for (let line of resp.data.result.trim().split(os.EOL)) {
            taskLogger(taskID, line.trim())
        }

        // The server slices the log by bytes, not by UTF-16 code units.
        return cursor + Buffer.byteLength(resp.data.result, "utf8")
    }

    private delay(ms: number) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

// Errors Vault itself answers with 503 when it cannot serve the request.
const vaultUnavailableErrors = ["Vault is sealed", "node is not active", "no active Vault instance found"]

// An error response from Vault itself, or a refused connection, means nothing was created. A lost or cut-off
// response, a redirect (a standby answers 307 when forwarding to the active node fails) or a gateway error, including
// a proxy's 503 after the upstream connection broke, may come after Vault has already accepted the request.
function requestMayHaveReachedServer(e: any): boolean {
    const status = e.response?.statusCode
    if (status != null) {
        if (status == 503) {
            return !vaultUnavailableErrors.includes(e.message)
        }
        return (status >= 300 && status < 400) || [502, 504].includes(status)
    }

    return !["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(e.code)
}
