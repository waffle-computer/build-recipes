/^[	 ]*VPATH[	 ]*=[	 ]*/{
h
s///
s/^/:/
s/[	 ]*$/:/
s/:$(srcdir):/:/g
s/:${srcdir}:/:/g
s/:@srcdir@:/:/g
s/^:*//
s/:*$//
x
s/\(=[	 ]*\).*/\1/
G
s/\n//
s/^[^=]*=[	 ]*$//
}

:t
/@[a-zA-Z_][a-zA-Z_0-9]*@/!b
s|@configure_input@|Makefile.  Generated from Makefile.in by configure.|;t t
s&@top_builddir@&.&;t t
s&@top_build_prefix@&&;t t
s&@srcdir@&.&;t t
s&@abs_srcdir@&/build/hello&;t t
s&@top_srcdir@&.&;t t
s&@abs_top_srcdir@&/build/hello&;t t
s&@builddir@&.&;t t
s&@abs_builddir@&/build/hello&;t t
s&@abs_top_builddir@&/build/hello&;t t

  s&@datadir@&${datarootdir}&g
  s&@docdir@&${datarootdir}/doc/${PACKAGE_TARNAME}&g
  s&@infodir@&${datarootdir}/info&g
  s&@localedir@&${datarootdir}/locale&g
  s&@mandir@&${datarootdir}/man&g
  s&\${datarootdir}&${prefix}/share&g
