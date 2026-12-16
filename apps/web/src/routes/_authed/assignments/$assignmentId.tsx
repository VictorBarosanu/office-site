// apps/web/src/routes/_authed/assignments/$assignmentId.tsx — one assignment, and its chat (week 10)
import { useSuspenseQuery } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { buttonVariants } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Chat } from "../../../chat";
import { assignmentQuery, workersQuery } from "../../../queries";

export const Route = createFileRoute("/_authed/assignments/$assignmentId")({
  component: AssignmentPage,
  loader: ({ context, params }) =>
    Promise.all([
      context.queryClient.query({
        ...assignmentQuery(params.assignmentId),
        staleTime: "static",
      }),
      context.queryClient.query({ ...workersQuery, staleTime: "static" }),
    ]),
  notFoundComponent: () => (
    <p className="text-muted-foreground">
      No such assignment.{" "}
      <Link className="underline" to="/assignments">
        All assignments
      </Link>
    </p>
  ),
});

function AssignmentPage() {
  const { assignmentId } = Route.useParams();
  const { data: assignment } = useSuspenseQuery(assignmentQuery(assignmentId));
  const { data: workers } = useSuspenseQuery(workersQuery);
  const { me } = Route.useRouteContext();
  const worker = workers.find((w) => w.id === assignment.workerId);
  return (
    <>
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="font-semibold text-2xl">{assignment.name}</h1>
          </CardTitle>
        </CardHeader>
        <CardContent>
          <p className="text-muted-foreground">
            {assignment.date} · {worker?.name} · {assignment.stops.length}{" "}
            entrances
          </p>
        </CardContent>
      </Card>
      <Chat meId={me.id} routeId={assignment.id} />
      <Link
        className={buttonVariants({ variant: "outline" })}
        to="/assignments"
      >
        All assignments
      </Link>
    </>
  );
}
