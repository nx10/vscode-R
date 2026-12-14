# Exercise the real backend selection without installing old httpgd binaries.
local({
  sess_env <- sess:::.sess_env
  old_plot_path <- sess_env$latest_plot_path
  sess_env$latest_plot_path <- tempfile(fileext = ".png")
  on.exit({
    sess:::runtime_stop()
    unlink(sess_env$latest_plot_path)
    sess_env$latest_plot_path <- old_plot_path
  })

  env <- new.env(parent = asNamespace("sess"))
  start <- sess:::runtime_start
  environment(start) <- env
  env$requireNamespace <- function(package, ...) {
    identical(package, "httpgd") && !is.null(version)
  }
  env$getNamespaceVersion <- function(package) {
    version
  }
  env$.install_httpgd_device_hook <- function() {
    function(...) NULL
  }
  versions <- list(NULL, "1.2.0", "2.0.1", "2.1.4", "3.0.0", "10.0.0")
  supported <- c(FALSE, FALSE, FALSE, FALSE, TRUE, TRUE)
  for (i in seq_along(versions)) {
    version <- versions[[i]]
    for (backend in c("auto", "httpgd")) {
      warnings <- character()
      messages <- character()
      withCallingHandlers(
        start(use_rstudioapi = FALSE, plot_backend = backend),
        warning = function(w) {
          warnings <<- c(warnings, conditionMessage(w))
          invokeRestart("muffleWarning")
        },
        message = function(m) {
          messages <<- c(messages, conditionMessage(m))
          invokeRestart("muffleMessage")
        }
      )
      expect_equal("sess.plot" %in% getTaskCallbackNames(), !supported[i])
      # Explicit httpgd warns; auto only tells about an outdated installed httpgd.
      outdated <- !supported[i] && !is.null(version)
      expect_length(warnings, if (backend == "httpgd" && !supported[i]) 1L else 0L)
      expect_length(
        grep("httpgd >= 3.0.0", messages, fixed = TRUE),
        if (backend == "auto" && outdated) 1L else 0L
      )
      for (text in c(warnings, messages)) {
        expect_true(grepl("httpgd >= 3.0.0", text, fixed = TRUE))
        if (outdated) expect_true(grepl(paste0("found ", version), text, fixed = TRUE))
      }
      sess:::runtime_stop()
    }
  }
})
