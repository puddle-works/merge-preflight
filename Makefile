# The behaviour runs git and gh as subprocesses (see the quality-ignore comment).
ACCEPTED_WARNINGS = deno-command

include puddle.mk

.PHONY: test
test: ## Run every extension test
	$(DENO) test --allow-read --allow-write --allow-run --allow-env extensions/models/
