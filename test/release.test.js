const { test } = require("node:test")
const assert = require("node:assert/strict")
const http = require("node:http")
const path = require("node:path")
const { spawn } = require("node:child_process")

const releaseBundle = path.join(__dirname, "..", "dist", "actions", "release", "index.js")
const publishBundle = path.join(__dirname, "..", "dist", "actions", "publish", "index.js")

function startServer(handler) {
    const requests = []
    const server = http.createServer((req, res) => {
        let body = ""
        req.on("data", (chunk) => (body += chunk))
        req.on("end", () => {
            requests.push({ method: req.method, url: req.url, body, token: req.headers["x-vault-token"] })
            handler(req, res, body)
        })
    })
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            resolve({ url: `http://127.0.0.1:${server.address().port}`, requests, close: () => server.close() })
        })
    })
}

function reply(res, code, obj) {
    const body = JSON.stringify(obj)
    res.writeHead(code, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) })
    res.end(body)
}

// Mirrors the trdl plugin: a task log grows by one chunk per log request and is sliced by byte offset.
function startVault(scenario) {
    const sc = {
        statuses: ["RUNNING", "RUNNING", "SUCCEEDED"],
        chunks: ["line 1\n", "line 2\n"],
        failingStatusRequests: [],
        failingLogRequests: [],
        ...scenario,
    }
    let statusRequests = 0
    let logRequests = 0
    let tokens = 0
    const usedTokens = new Set()

    return startServer((req, res) => {
        const url = new URL(req.url, "http://vault")

        if (url.pathname == "/v1/auth/approle/login") {
            if (sc.loginRedirect) {
                res.writeHead(307, { Location: sc.loginRedirect })
                return res.end()
            }
            return reply(res, 200, { auth: { client_token: `client-token-${++tokens}` } })
        }

        // AppRole tokens may be limited to a single use.
        const token = req.headers["x-vault-token"]
        if (sc.singleUseTokens && (!token || usedTokens.has(token))) {
            return reply(res, 403, { errors: ["permission denied"] })
        }
        usedTokens.add(token)

        if (url.pathname == "/v1/proj/release" || url.pathname == "/v1/proj/publish") {
            if (sc.busyCreates > 0) {
                sc.busyCreates--
                return reply(res, 400, { errors: ["busy"] })
            }
            if (sc.dropCreate) {
                return req.socket.destroy()
            }
            if (sc.cutCreate) {
                const body = JSON.stringify({ data: { task_uuid: "task-1" } })
                res.writeHead(200, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) })
                return res.write(body.slice(0, 10), () => req.socket.destroy())
            }
            if (sc.createStatus) {
                return reply(res, sc.createStatus, { errors: [sc.createError || "internal error"] })
            }
            return reply(res, 200, { data: { task_uuid: "task-1" } })
        }

        if (url.pathname == "/v1/proj/task/task-1") {
            statusRequests++
            if (sc.failingStatusRequests.includes(statusRequests)) {
                return reply(res, 500, { errors: ["internal error"] })
            }
            const status = sc.statuses[Math.min(statusRequests, sc.statuses.length) - 1]
            return reply(res, 200, { data: { status, reason: "task reason" } })
        }

        if (url.pathname == "/v1/proj/task/task-1/log") {
            if (sc.statuses[Math.max(Math.min(statusRequests, sc.statuses.length) - 1, 0)] == "QUEUED") {
                return reply(res, 400, { errors: ['Task "task-1" in queue'] })
            }
            logRequests++
            if (sc.failingLogRequests.includes(logRequests)) {
                return reply(res, 500, { errors: ["internal error"] })
            }
            const finished = statusRequests >= sc.statuses.length
            const log = Buffer.from(sc.chunks.slice(0, finished ? sc.chunks.length : logRequests).join(""))
            const offset = parseInt(url.searchParams.get("offset"))
            return reply(res, 200, { data: { result: log.subarray(offset).toString() } })
        }

        reply(res, 404, { errors: [`unexpected request ${req.method} ${req.url}`] })
    })
}

function runRelease(vaultAddr, inputs, bundle = releaseBundle) {
    const env = {
        PATH: process.env.PATH,
        "INPUT_VAULT-ADDR": vaultAddr,
        "INPUT_PROJECT-NAME": "proj",
        "INPUT_GIT-TAG": "v1.2.3",
        "INPUT_VAULT-AUTH-METHOD": "approle",
        "INPUT_VAULT-ROLE-ID": "role-id",
        "INPUT_VAULT-SECRET-ID": "secret-id",
        INPUT_RETRY: "false",
        ...inputs,
    }
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [bundle], { env, timeout: 20000, killSignal: "SIGKILL" })
        let stdout = ""
        child.stdout.on("data", (chunk) => (stdout += chunk))
        child.stderr.on("data", (chunk) => (stdout += chunk))
        child.on("close", (code) => resolve({ code, stdout }))
    })
}

function taskLines(stdout) {
    return stdout.split("\n").filter((line) => line.startsWith("[task-1] ") && !line.includes("Started release task"))
}

test("prints a non-ASCII task log once and succeeds", { timeout: 30000 }, async () => {
    const vault = await startVault({ statuses: ["RUNNING", "RUNNING", "RUNNING", "RUNNING", "SUCCEEDED"], chunks: ["Я🙂\n", "é\n", "abc\n", "Конец\n"] })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(taskLines(result.stdout), ["[task-1] Я🙂", "[task-1] é", "[task-1] abc", "[task-1] Конец"])
})

test("fails instead of hanging when polling the task fails and retry is disabled", { timeout: 30000 }, async () => {
    const vault = await startVault({ failingStatusRequests: [2] })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /stopped watching trdl task task-1 because retry is disabled .*: the task may still be running/)
})

test("keeps watching the same task after a failed poll when retry is enabled", { timeout: 30000 }, async () => {
    const vault = await startVault({ failingStatusRequests: [2] })
    const result = await runRelease(vault.url, { INPUT_RETRY: "true" })
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/release").length, 1)
    assert.deepEqual(taskLines(result.stdout), ["[task-1] line 1", "[task-1] line 2"])
})

test("fails when the task is canceled", { timeout: 30000 }, async () => {
    const vault = await startVault({ statuses: ["RUNNING", "CANCELED"] })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /trdl task task-1 has been canceled: task reason/)
})

test("does not create the task again when the create response is lost", { timeout: 30000 }, async () => {
    const vault = await startVault({ dropCreate: true })
    const result = await runRelease(vault.url, { INPUT_RETRY: "true" })
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /the task may have been created/)
    assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/release").length, 1)
})

test("does not follow redirects with the AppRole secret", { timeout: 30000 }, async () => {
    const other = await startServer((req, res) => reply(res, 200, { auth: { client_token: "client-token" } }))
    const vault = await startVault({ loginRedirect: `${other.url}/v1/auth/approle/login` })
    const result = await runRelease(vault.url)
    vault.close()
    other.close()

    assert.equal(result.code, 1, result.stdout)
    assert.deepEqual(other.requests, [])
})

test("stops retrying after maxDelay seconds", { timeout: 30000 }, async () => {
    const vault = await startVault({ createStatus: 500 })
    const result = await runRelease(vault.url, { INPUT_RETRY: "true", INPUT_MAXDELAY: "1" })
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /exceeded maximum retry duration of 1 seconds/)
})

test("fails when the task has failed", { timeout: 30000 }, async () => {
    const vault = await startVault({ statuses: ["RUNNING", "FAILED"] })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /trdl task task-1 has failed: task reason/)
})

for (const [status, error] of [[502, "internal error"], [504, "internal error"], [503, "upstream connect error"], [503, "upstream reset; node is not active"], [502, "busy"], [307, "internal error"]]) {
    test(`does not create the task again after a ${status} response "${error}"`, { timeout: 30000 }, async () => {
        const vault = await startVault({ createStatus: status, createError: error })
        const result = await runRelease(vault.url, { INPUT_RETRY: "true" })
        vault.close()

        assert.equal(result.code, 1, result.stdout)
        assert.match(result.stdout, /the task may have been created/)
        assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/release").length, 1)
    })
}

test("logs in with AppRole before every request", { timeout: 30000 }, async () => {
    const vault = await startVault({ singleUseTokens: true, busyCreates: 1 })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    const logins = vault.requests.filter((r) => r.url == "/v1/auth/approle/login").length
    assert.equal(logins, vault.requests.length - logins)
})

for (const error of ["Vault is sealed", "node is not active", "no active Vault instance found"]) {
    test(`treats a 503 "${error}" from Vault as a failure that did not create the task`, { timeout: 30000 }, async () => {
        const vault = await startVault({ createStatus: 503, createError: error })
        const result = await runRelease(vault.url)
        vault.close()

        assert.equal(result.code, 1, result.stdout)
        assert.match(result.stdout, /operation failed and retry is disabled/)
        assert.doesNotMatch(result.stdout, /the task may have been created/)
    })
}

test("does not create the task again when the create response is cut off", { timeout: 30000 }, async () => {
    const vault = await startVault({ cutCreate: true })
    const result = await runRelease(vault.url, { INPUT_RETRY: "true" })
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /the task may have been created/)
    assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/release").length, 1)
})

for (const status of ["FAILED", "CANCELED"]) {
    test(`schedules a ${status} task to start again in a minute when retry is enabled`, { timeout: 30000 }, async () => {
        const vault = await startVault({ statuses: ["RUNNING", status] })
        const result = await runRelease(vault.url, { INPUT_RETRY: "true" })
        vault.close()

        assert.equal(result.code, null, "the action waits for the restart until the test stops it")
        assert.match(result.stdout, /Retrying proj\/release in 1 minute/)
        assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/release").length, 1)
    })
}

test("stops waiting for a busy server after maxDelay seconds", { timeout: 30000 }, async () => {
    const vault = await startVault({ busyCreates: 2 })
    const result = await runRelease(vault.url, { INPUT_MAXDELAY: "1" })
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /exceeded maximum retry duration of 1 seconds: server is busy/)
})

for (const [action, bundle] of [["release", releaseBundle], ["publish", publishBundle]]) {
    for (const retry of ["false", "true"]) {
        test(`${action} with maxDelay 0 and retry ${retry} does not wait for a busy server`, { timeout: 30000 }, async () => {
            const vault = await startVault({ busyCreates: 1 })
            const result = await runRelease(vault.url, { INPUT_RETRY: retry, INPUT_MAXDELAY: "0" }, bundle)
            vault.close()

            assert.equal(result.code, 1, result.stdout)
            assert.match(result.stdout, /exceeded maximum retry duration of 0 seconds: server is busy/)
            assert.equal(vault.requests.filter((r) => r.url == `/v1/proj/${action}`).length, 1)
        })
    }
}

test("watches a running task to the end with maxDelay 0", { timeout: 30000 }, async () => {
    const vault = await startVault({})
    const result = await runRelease(vault.url, { INPUT_RETRY: "true", INPUT_MAXDELAY: "0" })
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(taskLines(result.stdout), ["[task-1] line 1", "[task-1] line 2"])
    assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/task/task-1").length, 3)
})

test("does not repeat a failed poll with maxDelay 0", { timeout: 30000 }, async () => {
    const vault = await startVault({ failingStatusRequests: [1] })
    const result = await runRelease(vault.url, { INPUT_RETRY: "true", INPUT_MAXDELAY: "0" })
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /stopped watching trdl task task-1 because maxDelay of 0 seconds ran out/)
    assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/task/task-1").length, 1)
})

for (const maxDelay of ["6h", "-1", "1.5", "+60", "0x3c"]) {
    test(`fails on maxDelay ${maxDelay} before contacting Vault`, { timeout: 30000 }, async () => {
        const vault = await startVault({})
        const result = await runRelease(vault.url, { INPUT_MAXDELAY: maxDelay })
        vault.close()

        assert.equal(result.code, 1, result.stdout)
        assert.ok(result.stdout.includes(`maxDelay must be a whole number of seconds (digits only), got "${maxDelay}"`), result.stdout)
        assert.equal(vault.requests.length, 0)
    })
}

test("stops repeating a failed poll after maxDelay seconds", { timeout: 30000 }, async () => {
    const vault = await startVault({ failingStatusRequests: [1, 2] })
    const result = await runRelease(vault.url, { INPUT_RETRY: "true", INPUT_MAXDELAY: "1" })
    vault.close()

    assert.equal(result.code, 1, result.stdout)
    assert.match(result.stdout, /stopped watching trdl task task-1 because maxDelay of 1 seconds ran out .*: the task may still be running/)
    assert.equal(vault.requests.filter((r) => r.url == "/v1/proj/release").length, 1)
})

test("waits for a queued task without reading its log", { timeout: 30000 }, async () => {
    const vault = await startVault({ statuses: ["QUEUED", "RUNNING", "SUCCEEDED"] })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(taskLines(result.stdout), ["[task-1] line 1", "[task-1] line 2"])
})

test("publishes with a Vault token", { timeout: 30000 }, async () => {
    const vault = await startVault({})
    const result = await runRelease(vault.url, { "INPUT_VAULT-AUTH-METHOD": "", "INPUT_VAULT-ROLE-ID": "", "INPUT_VAULT-SECRET-ID": "", "INPUT_VAULT-TOKEN": "static-token" }, publishBundle)
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    assert.deepEqual(vault.requests.map((r) => `${r.method} ${r.url.split("?")[0]}`).filter((r) => !r.includes("/task/")), ["POST /v1/proj/publish"])
    assert.deepEqual([...new Set(vault.requests.map((r) => r.token))], ["static-token"])
    assert.deepEqual(taskLines(result.stdout), ["[task-1] line 1", "[task-1] line 2"])
})

test("succeeds when the log of a succeeded task cannot be read", { timeout: 30000 }, async () => {
    const vault = await startVault({ statuses: ["RUNNING", "SUCCEEDED"], failingLogRequests: [2] })
    const result = await runRelease(vault.url)
    vault.close()

    assert.equal(result.code, 0, result.stdout)
    assert.match(result.stdout, /Reading the log of trdl task task-1, which has finished as SUCCEEDED/)
})

for (const [statuses, failingLogRequest, message] of [
    [["RUNNING", "SUCCEEDED"], 1, /stopped watching trdl task task-1 .*: the task may still be running/],
    [["RUNNING", "FAILED"], 2, /trdl task task-1 has failed: task reason/],
    [["RUNNING", "CANCELED"], 2, /trdl task task-1 has been canceled: task reason/],
]) {
    test(`fails when the log cannot be read while the task is ${statuses[failingLogRequest - 1]}`, { timeout: 30000 }, async () => {
        const vault = await startVault({ statuses, failingLogRequests: [failingLogRequest] })
        const result = await runRelease(vault.url)
        vault.close()

        assert.equal(result.code, 1, result.stdout)
        assert.match(result.stdout, message)
    })
}
