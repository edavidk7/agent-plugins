# task-eta

A line under the Claude Code spinner: a histogram of your past turn durations and a guess at how far along the current one is.

```
current task │▂▃▅▇██▇▅▄▃▃▂│ 33% ±14 · 3m56s in · ~3m35s left
```

Pink is where the turn will most likely end. It learns from your last 300 turns and needs 5 before it shows anything.

## Install

```
/plugin install task-eta --marketplace edavidk7/claude-task-eta
```

Answer `y` to add the marketplace, then pick a scope.
