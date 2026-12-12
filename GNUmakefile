default: fmt lint build generate test testacc

fmt:
	gofmt -s -w -e .

lint:
	golangci-lint run

lint-tests:
	@echo "Checking for compile errors in tests..."
	cd test && go list ./... | grep -v '/data' | xargs go test -run='^$$'

build:
	rm -f ./bin/terraform-provider-rancher2
	go build -o ./bin/ -v ./...

generate:
	cd tools; go generate ./...

test: # run unit tests
	gotestsum --format standard-verbose --jsonfile report.json --post-run-command "./test/summarize.sh" -- ./... -v -p=10 -timeout=300s -cover

testacc: # run all acceptance tests
	./run_tests.sh

dt: # run specific unit test eg. `make dt -- t=<testname>`
	gotestsum --format standard-verbose -- $(t)

et: build # run specific acceptance test eg. `make et -- t=<testname>`
	./run_tests.sh -t $(t)

clean: # clean up test leftovers eg. `make clean -- i=<identifier>`
	./run_tests.sh -c $(i)

test-integration: build # run local integration tests eg. `make test-integration TARGET=<resource_or_path>`
	@if [ -z "$(TARGET)" ]; then \
		echo "[ERROR] TARGET is required. Example: make test-integration TARGET=rancher2_cluster_v2"; \
		exit 1; \
	fi
	cd test && TEST_TARGET="$(TARGET)" go test -v -timeout=20m ./integration

lint-workflows:
	actionlint && \
	cd .github/workflows/scripts && \
	while read -r file; do node --check "$$file"; done <<<"$$(find . -type f \( -name "*.js" \))"

lint-commit: # validate COMMIT_MSG like CI, eg. `COMMIT_MSG="dev: x" make lint-commit COMMIT_FILES_FILE=<nul-separated list>`
	@COMMIT_FILES_FILE="$(COMMIT_FILES_FILE)" node .github/workflows/scripts/lint-commit.js

.PHONY: fmt lint lint-tests build install generate test testacc dt et clean lint-workflows lint-commit

# --- Standard targets added by gemini-dir-update ---
unit:
	@$(MAKE) test

acc:
	@$(MAKE) testacc

.PHONY: unit acc
