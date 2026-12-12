package mosaipy.example;
/** A tiny external library for test-base (step "070 external library (dex)"). */
public class Sum {
  public static int sum(int a, int b) { return a + b; }
  public static String call(Greeter g, String name) { return "external:" + g.greet(name); }
}
