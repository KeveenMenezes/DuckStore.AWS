# Ordering Functional Tests

Ordering has no HTTP API: `ordersByCustomer` and `deleteOrder` are AppSync direct DynamoDB resolvers
(ADR-0009). These tests boot the Aspire AppHost through `DistributedApplicationTestingBuilder`, trimmed to
the two resources they need, and run the resolvers' DynamoDB operations (GSI1 query, `DeleteItem`) against
the seeded `ordering` table.

## Prerequisites

Docker must be running: DynamoDB Local is a container.

## Running the tests

```bash
dotnet test tests/Services/Ordering/Ordering.FunctionalTests/Ordering.FunctionalTests.csproj
```

`OrderingApiFixture`:
1. creates the AppHost and removes every resource except `dynamo` (DynamoDB Local, fixed port 8000) and
   `ordering-data-seeder`;
2. starts them and polls DynamoDB Local until the seeder has written order `ORD_1`;
3. hands the tests an `IAmazonDynamoDB` client pointed at `http://localhost:8000`.

Startup takes about 20 seconds. Don't start the full graph here: with every Lambda compiled and started
through `dotnet run`, plus Elasticsearch and Kibana, it takes about 5 minutes and timed out in CI. A test
that needs another resource adds its name to `RequiredResources`, together with everything that resource
waits for.

## Troubleshooting

- **Startup times out**: Docker isn't running, or port 8000 is taken (for example by an Aspire session
  started with `dotnet run --project src/AppHost`).
- **Missing .NET 11 runtime** (only a newer one installed): run with `DOTNET_ROLL_FORWARD=Major`.
