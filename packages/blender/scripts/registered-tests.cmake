cmake_minimum_required(VERSION 3.24)

# CTest omits commands when the executable exists only in the guest. Let CMake
# decode its generated arguments into the JSON trace without running any test.
function(add_test)
endfunction()
function(set_tests_properties)
endfunction()
function(subdirs directory)
  include("${CMAKE_CURRENT_LIST_DIR}/${directory}/CTestTestfile.cmake")
endfunction()

include("${CMAKE_CURRENT_BINARY_DIR}/CTestTestfile.cmake")
