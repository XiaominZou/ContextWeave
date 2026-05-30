Set-Location 'E:\vibecoding\sdk\v2\ContextWeave'
$ErrorActionPreference = 'Continue'

New-Item -ItemType Directory -Force -Path 'logs' | Out-Null
$log = 'logs\swepro-next100-notutanota-ab-lane-glm51-r1.log'
Start-Transcript -Path $log -Append | Out-Null

Write-Host "Started next100 run at $(Get-Date -Format o)"

for ($i = 1; $i -le 10; $i++) {
  $batch = ('{0:D2}' -f $i)
  $subset = "data/swe-bench-pro/subsets/next100-notutanota-unmeasured-batch$batch.jsonl"
  $runId = "opencode-swepro-next100-notutanota-batch$batch-ab-lane-glm51-r1"
  $resultsDir = "results/swepro-next100-notutanota-batch$batch-ab-lane-glm51-r1"
  $workspaceRoot = "workspaces/swepro-next100-notutanota-batch$batch-ab-lane"
  $predRoot = "results/swepro-preds-next100-notutanota-batch$batch-ab-lane"
  $sweCommand = "npx tsx packages/benchmark/scripts/run-swepro-opencode-instance.ts --instance-id {instanceId} --model zhipu/GLM-5.1 --workspace-root $workspaceRoot --pred-root $predRoot --timeout-ms 1800000 --reuse --title false --idle-after-output-ms 60000"

  Write-Host "===== Batch $batch started at $(Get-Date -Format o) ====="
  & npx tsx packages/benchmark/scripts/run-opencode-swepro-ab.ts `
    --instances $subset `
    --variants native,platform `
    --benchmark-run-id $runId `
    --results-dir $resultsDir `
    --swe-command $sweCommand `
    --timeout-ms 1800000 `
    --context-mode replace
  Write-Host "===== Batch $batch finished with exit $LASTEXITCODE at $(Get-Date -Format o) ====="
}

Write-Host "Finished next100 run at $(Get-Date -Format o)"
Stop-Transcript | Out-Null
