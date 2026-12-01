# Guildhouse shortcuts for macOS and Linux. Run from the repo root.
SHELL := /bin/sh

PNPM ?= corepack pnpm
DATA_DIR ?= .data/guild-preview
LOCAL_DATA_DIR ?= .data/guild-local
PORT ?= 4317
LLAMA_PORT ?= 8080
LLAMA_KEY_FILE ?= $(HOME)/spark-spike/.local-key
MODEL ?=
MMPROJ ?=
CONTEXT ?= 8192
VISION ?= 0

export DATA_DIR LOCAL_DATA_DIR PORT LLAMA_PORT LLAMA_KEY_FILE MODEL MMPROJ CONTEXT VISION

build_web = $(PNPM) --filter @covenant-hq/web build
start_server = $(PNPM) --filter @covenant-hq/server start

define check_llama
command -v llama-server >/dev/null || { printf '%s\n' 'llama-server was not found on PATH.' >&2; exit 1; }; \
test -f "$$MODEL" && test -r "$$MODEL" || { printf '%s\n' 'Set MODEL to a readable GGUF file.' >&2; exit 1; }; \
set --; \
if [ -n "$$MMPROJ" ]; then \
	test -f "$$MMPROJ" && test -r "$$MMPROJ" || { printf '%s\n' 'MMPROJ must point to a readable GGUF file.' >&2; exit 1; }; \
	set -- --mmproj "$$MMPROJ"; \
fi; \
test -f "$$LLAMA_KEY_FILE" && test -s "$$LLAMA_KEY_FILE" && test -r "$$LLAMA_KEY_FILE" || { \
	printf '%s\n' 'Set LLAMA_KEY_FILE to a non-empty readable API key file. See docs/spark/demo.md.' >&2; exit 1; }
endef

run_llama = llama-server -m "$$MODEL" "$$@" -c "$$CONTEXT" --host 127.0.0.1 --port "$$LLAMA_PORT" --api-key-file "$$LLAMA_KEY_FILE"

define local_env
if [ -s "$$LLAMA_KEY_FILE" ] && [ -r "$$LLAMA_KEY_FILE" ]; then \
	key=$$(cat "$$LLAMA_KEY_FILE") && test -n "$$key" || exit 1; \
	export GUILDHOUSE_LOCAL_API_KEY="$$key"; \
fi; \
export COVENANT_HQ_DATA_DIR="$$LOCAL_DATA_DIR" COVENANT_HQ_PORT="$$PORT" GUILDHOUSE_ALLOW_LIVE="$${GUILDHOUSE_ALLOW_LIVE:-1}" COVENANT_HQ_TRANSPORT=local; \
export GUILDHOUSE_LOCAL_BASE_URL="http://127.0.0.1:$$LLAMA_PORT/v1" GUILDHOUSE_LOCAL_VISION="$$VISION"
endef

define check_llama_port
node -e '\
	const port = Number(process.env.LLAMA_PORT); \
	if (!/^[0-9]+$$/.test(process.env.LLAMA_PORT) || port < 1 || port > 65535) { \
		console.error("Set LLAMA_PORT to an integer from 1 to 65535."); process.exit(1); \
	} \
	const host = "127.0.0.1"; \
	const probe = require("node:net").createServer(); \
	probe.once("error", (err) => { \
		console.error(err.code === "EADDRINUSE" \
			? `A listener already occupies $${host}:$${port}. Run make start without MODEL to use it, or choose another LLAMA_PORT.` \
			: `Cannot listen on $${host}:$${port}: $${err.code}.`); \
		process.exitCode = 1; \
	}); \
	probe.listen(port, host, () => probe.close());'
endef

.PHONY: help setup build preview llama start local llama-status check

help:
	@printf '%s\n' \
		'make setup                  Install the locked dependencies' \
		'make start                  Serve Guildhouse with vision against an existing llama-server' \
		'make start MODEL=/path/to/model.gguf [MMPROJ=/path/to/projector.gguf]  Start and stop both servers together' \
		'make preview                Serve a simulated demo without a model' \
		'make llama MODEL=/path/to/model.gguf [MMPROJ=/path/to/projector.gguf]' \
		'make llama-status           Show the model port listener and HTTP health' \
		'make local [VISION=1]       Serve Guildhouse against llama-server' \
		'make check                  Run the repository checks'

setup:
	$(PNPM) install --frozen-lockfile

build:
	$(build_web)

preview: build
	@export COVENANT_HQ_TRANSPORT=mock COVENANT_HQ_DATA_DIR="$$DATA_DIR" COVENANT_HQ_PORT="$$PORT" GUILDHOUSE_ALLOW_LIVE=false; \
	$(PNPM) seed:demo && exec $(PNPM) --filter @covenant-hq/server start

llama:
	@$(check_llama); \
	exec $(run_llama)

llama-status:
	@printf 'Listener on port %s:\n' "$$LLAMA_PORT"; \
	lsof -nP -iTCP:"$$LLAMA_PORT" -sTCP:LISTEN || printf '%s\n' '(no listener found)'; \
	curl -sS -i --max-time 5 "http://127.0.0.1:$$LLAMA_PORT/health"

start: VISION = 1
ifeq ($(strip $(MODEL)),)
start: local
else
start:
	@$(check_llama); \
	command -v curl >/dev/null || { printf '%s\n' 'curl is required to check llama-server readiness.' >&2; exit 1; }; \
	$(check_llama_port) || exit 1; \
	$(build_web) || exit 1; \
	$(check_llama_port) || exit 1; \
	llama_pid= server_pid=; \
	cleanup() { \
		trap '' INT TERM; \
		for pid in "$$server_pid" "$$llama_pid"; do \
			if [ -n "$$pid" ]; then kill "$$pid" 2>/dev/null || :; fi; \
		done; \
		for pid in "$$server_pid" "$$llama_pid"; do \
			if [ -n "$$pid" ]; then wait "$$pid" 2>/dev/null || :; fi; \
		done; \
	}; \
	trap cleanup EXIT; \
	trap 'exit 130' INT; \
	trap 'exit 143' TERM; \
	$(run_llama) & llama_pid=$$!; \
	health_url="http://127.0.0.1:$$LLAMA_PORT/health"; \
	deadline=$$(($$(date +%s) + 60)); \
	printf 'Waiting up to 60 seconds for llama-server at %s\n' "$$health_url"; \
	while :; do \
		status=$$(curl -q --noproxy '*' -s --max-time 1 -o /dev/null -w '%{http_code}' "$$health_url") || status=; \
		kill -0 "$$llama_pid" 2>/dev/null || { printf '%s\n' 'llama-server exited before becoming ready.' >&2; exit 1; }; \
		if [ "$$status" = 200 ]; then break; fi; \
		if [ "$$(date +%s)" -ge "$$deadline" ]; then \
			printf 'Timed out waiting for llama-server at %s\n' "$$health_url" >&2; exit 1; \
		fi; \
		sleep 1; \
	done; \
	VISION=1; \
	$(local_env); \
	$(start_server) & server_pid=$$!; \
	wait "$$server_pid"; status=$$?; server_pid=; exit "$$status"
endif

local: build
	@$(local_env); \
	exec $(start_server)

check:
	$(PNPM) secret-scan
	$(PNPM) lint
	$(PNPM) typecheck
	$(PNPM) test
